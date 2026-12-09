//! Which file a SQLite connection opened, read from the connection's own handle rather than from
//! its path (#4684), for the idle connections' identity ([`crate::idle::Idle::connect`]).
//!
//! A path read before and after the open would not do: a file swapped in at the path for the open
//! and back out after it leaves both reads naming the original file while the connection holds the
//! other one.
//!
//! - **Windows.** `SQLITE_FCNTL_WIN32_GET_HANDLE` answers the main database's own `HANDLE`.
//! - **Unix.** `SQLITE_FCNTL_FILESTAT` appends a description of the main database's file, which
//!   for the unix VFS begins with its own descriptor: `{"h":<fd>,"vfs":"unix…`. SQLite compiles it
//!   only with `SQLITE_ENABLE_FILESTAT`, which the repository's `.cargo/config.toml` passes to the
//!   bundled SQLite's build (`LIBSQLITE3_FLAGS`), for Umbel's workspace and Loam OS's. SQLite
//!   documents the opcode as diagnostic, so the form of its description is not a stable
//!   interface: only the form above is read. Built without it,
//!   the file control answers `SQLITE_NOTFOUND`; either way the connection's file is then not
//!   known, and the set reads by path.
//!
//! The handle or descriptor is borrowed, never duplicated or closed: its identity is read in place
//! (the volume and 128-bit file id on Windows, the device and inode on Unix, as
//! [`crate::idle::file_at`] reads them), and the connection is borrowed throughout, so the handle
//! it keeps stays open. Closing any descriptor of the file, even a duplicate, would release every
//! POSIX lock this process holds on it, which is why SQLite itself defers such closes.
//!
//! This module is one of the crate's two scoped exceptions to its `unsafe_code` lint (with
//! `memory/exclusion.rs`): the file control, and borrowing the handle or descriptor it answers,
//! each with its `SAFETY` comment.

#![allow(unsafe_code)]

use rusqlite::Connection;

use crate::idle::FileId;

/// The identity of the file `conn`'s main database is open on, read from the connection's own
/// handle; `None` where that cannot be read.
pub(crate) fn handle_id(conn: &Connection) -> Option<FileId> {
    #[cfg(windows)]
    {
        windows::handle_id(conn)
    }
    #[cfg(unix)]
    {
        unix::handle_id(conn)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = conn;
        None
    }
}

#[cfg(windows)]
mod windows {
    use std::os::windows::io::{BorrowedHandle, RawHandle};

    use rusqlite::{Connection, ffi};

    use crate::idle::FileId;

    pub(super) fn handle_id(conn: &Connection) -> Option<FileId> {
        let mut handle: RawHandle = std::ptr::null_mut();
        // SAFETY: `conn.handle()` is the live `sqlite3*` of a connection this thread holds, the
        // database name is NUL-terminated, and `SQLITE_FCNTL_WIN32_GET_HANDLE` writes one `HANDLE`
        // to the pointer it is given, which points at `handle`.
        let rc = unsafe {
            ffi::sqlite3_file_control(
                conn.handle(),
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_WIN32_GET_HANDLE,
                (&raw mut handle).cast(),
            )
        };
        // `INVALID_HANDLE_VALUE` is -1.
        if rc != ffi::SQLITE_OK || handle.is_null() || handle.addr() == usize::MAX {
            return None;
        }
        // SAFETY: `handle` is the open handle SQLite keeps for `conn`'s main database. It stays
        // open while `conn` is borrowed, which outlasts this borrow, and it is only read.
        let borrowed = unsafe { BorrowedHandle::borrow_raw(handle) };
        umbel_windows::file_id::file_id_128(borrowed).ok()
    }
}

#[cfg(unix)]
mod unix {
    use std::ffi::CStr;
    use std::os::fd::{BorrowedFd, RawFd};

    use rusqlite::{Connection, ffi};

    use crate::idle::FileId;

    pub(super) fn handle_id(conn: &Connection) -> Option<FileId> {
        let fd = descriptor(conn)?;
        // SAFETY: `fd` is the descriptor SQLite keeps for `conn`'s main database. It stays open
        // while `conn` is borrowed, which outlasts this borrow, and it is only read: `fstat`
        // neither duplicates nor closes it.
        let borrowed = unsafe { BorrowedFd::borrow_raw(fd) };
        let st = rustix::fs::fstat(borrowed).ok()?;
        // As `std`'s `MetadataExt::dev` and `ino` read them ([`crate::idle::file_at`]).
        #[allow(clippy::unnecessary_cast)]
        let id = (st.st_dev as u64, u128::from(st.st_ino as u64));
        Some(id)
    }

    /// The descriptor of `conn`'s main database, from `SQLITE_FCNTL_FILESTAT`.
    pub(super) fn descriptor(conn: &Connection) -> Option<RawFd> {
        filestat(conn).as_deref().and_then(parse)
    }

    /// `SQLITE_FCNTL_FILESTAT`'s description of `conn`'s main database file, or `None` when
    /// SQLite was built without it.
    pub(super) fn filestat(conn: &Connection) -> Option<Vec<u8>> {
        // SAFETY: `conn.handle()` is the live `sqlite3*` of a connection this thread holds, and the
        // database name is NUL-terminated. `sqlite3_str_new` answers a string object (on failure
        // one in an error state, never null), which `SQLITE_FCNTL_FILESTAT` takes as its argument
        // and appends to. `sqlite3_str_finish` destroys it and answers null or a NUL-terminated
        // buffer from `sqlite3_malloc64`, copied here before `sqlite3_free` (which takes null).
        unsafe {
            let db = conn.handle();
            let text = ffi::sqlite3_str_new(db);
            let rc = ffi::sqlite3_file_control(
                db,
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_FILESTAT,
                text.cast(),
            );
            let text = ffi::sqlite3_str_finish(text);
            let copied = (rc == ffi::SQLITE_OK && !text.is_null())
                .then(|| CStr::from_ptr(text).to_bytes().to_vec());
            ffi::sqlite3_free(text.cast());
            copied
        }
    }

    /// The descriptor in a unix VFS's description, `{"h":<fd>,"vfs":"unix…` (`unixFileControl`);
    /// `None` for anything else.
    pub(super) fn parse(text: &[u8]) -> Option<RawFd> {
        let rest = text.strip_prefix(br#"{"h":"#)?;
        let digits = rest.iter().take_while(|b| b.is_ascii_digit()).count();
        let (fd, rest) = rest.split_at(digits);
        if digits == 0 || !rest.starts_with(br#","vfs":"unix"#) {
            return None;
        }
        std::str::from_utf8(fd).ok()?.parse().ok()
    }
}

/// `SQLITE_FCNTL_FILESTAT`'s description of `conn`'s main database file, for the tests.
#[cfg(all(test, unix))]
pub(crate) fn filestat(conn: &Connection) -> Option<String> {
    unix::filestat(conn).map(|text| String::from_utf8_lossy(&text).into_owned())
}

/// The descriptor of `conn`'s main database, for the tests.
#[cfg(all(test, unix))]
pub(crate) fn descriptor(conn: &Connection) -> Option<std::os::fd::RawFd> {
    unix::descriptor(conn)
}

#[cfg(all(test, unix))]
mod tests {
    use super::unix::parse;

    #[test]
    fn only_a_unix_vfs_description_names_a_descriptor() {
        assert_eq!(
            parse(br#"{"h":7,"vfs":"unix","eFileLock":"SHARED"}"#),
            Some(7)
        );
        assert_eq!(parse(br#"{"h":12,"vfs":"unix-excl"}"#), Some(12));
        assert_eq!(parse(br#"{"h":-1,"vfs":"unix"}"#), None);
        assert_eq!(parse(br#"{"h":7,"vfs":"memdb"}"#), None);
        assert_eq!(parse(br#"{"h":,"vfs":"unix"}"#), None);
        assert_eq!(parse(br#"{"h":99999999999,"vfs":"unix"}"#), None);
        assert_eq!(parse(b""), None);
    }

    /// Umbel's build turns `SQLITE_FCNTL_FILESTAT` on (`.cargo/config.toml`): without it every
    /// set would lose its identity and read by path.
    #[test]
    fn the_bundled_sqlite_describes_a_connection_s_file() {
        let dir = tempfile::tempdir().unwrap();
        let conn = rusqlite::Connection::open(dir.path().join("db.sqlite3")).unwrap();
        let text = super::filestat(&conn).expect("SQLite built with SQLITE_ENABLE_FILESTAT");
        assert!(text.starts_with(r#"{"h":"#), "{text}");
        assert!(super::descriptor(&conn).is_some_and(|fd| fd > 2));
    }
}

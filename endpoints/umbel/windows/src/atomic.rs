//! Durable atomic file replacement and metadata flush on Windows (phase 6 specification, D240).
//!
//! Rust's `std::fs::rename` on Windows may use `SetFileInformationByHandle(FileRenameInfoEx)`
//! without write-through semantics. [`replace_file_write_through`] calls Win32 `MoveFileExW`
//! directly with `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH` so an atomic `move.json`
//! replacement is durable on NTFS before the call returns.

#![allow(unsafe_code)]

use std::fs::OpenOptions;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows_sys::Win32::Storage::FileSystem::{
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
};

fn wide_null(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// Atomically replace `to` with `from` using Win32
/// `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)`.
///
/// # Errors
/// Returns the OS error reported by `MoveFileExW` (for example `ERROR_SHARING_VIOLATION` or
/// `ERROR_ACCESS_DENIED` if another process holds `to` open without `FILE_SHARE_DELETE`).
pub fn replace_file_write_through(from: &Path, to: &Path) -> io::Result<()> {
    let from_w = wide_null(from);
    let to_w = wide_null(to);
    // SAFETY: `from_w` and `to_w` are NUL-terminated UTF-16 buffers that remain live for the
    // duration of the `MoveFileExW` call.
    let ok = unsafe {
        MoveFileExW(
            from_w.as_ptr(),
            to_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Flush file data and NTFS metadata for `path` without modifying any bytes by opening a
/// write-access handle (with Rust's default full sharing flags) and calling `FlushFileBuffers`
/// (`File::sync_all`).
///
/// Used as D240's post-rename observer durability barrier on Windows before acting on an observed
/// `move.json` transition.
///
/// # Errors
/// Returns any OS error opening `path` for write access or flushing its buffers.
pub fn flush_file_metadata(path: &Path) -> io::Result<()> {
    let file = OpenOptions::new().write(true).open(path)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{flush_file_metadata, replace_file_write_through};

    #[test]
    fn write_through_replace_overwrites_existing_and_flushes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("move.json");
        let temp = dir.path().join(".move.json.tmp");
        fs::write(&target, b"{\"state\":\"copying\"}\n").expect("write initial");
        fs::write(&temp, b"{\"state\":\"verified\"}\n").expect("write temp");

        replace_file_write_through(&temp, &target).expect("replace_file_write_through");
        assert!(!temp.exists());
        assert_eq!(
            fs::read(&target).expect("read target"),
            b"{\"state\":\"verified\"}\n"
        );
        flush_file_metadata(&target).expect("flush_file_metadata");
    }
}

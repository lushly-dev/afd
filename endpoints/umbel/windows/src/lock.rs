//! Non-blocking byte-range locks on a high sentinel offset for server presence files (D270, #4251).
//!
//! Locking byte `0..u64::MAX` via `std::fs::File::try_lock()` enforces mandatory byte-range
//! locking across `ReadFile` on Windows, causing any external reader (`std::fs::read`, workspace
//! canary scans, backup tools) of a 0-byte presence file to fail with `ERROR_LOCK_VIOLATION`
//! (os error 33). Locking a single sentinel byte far past EOF (`0x7FFF_FFFF_0000_0000`) preserves
//! identical exclusive/shared lock coordination between servers, sweepers, and `probe_servers`
//! without blocking reads of the 0-byte file.

#![allow(unsafe_code)]

use std::fs::File;
use std::io;
use std::os::windows::io::AsRawHandle;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx, UnlockFileEx,
};
use windows_sys::Win32::System::IO::{OVERLAPPED, OVERLAPPED_0, OVERLAPPED_0_0};

/// High 32 bits of the 1-byte sentinel lock offset (`0x7FFF_FFFF_0000_0000`), far past EOF of any
/// 0-byte presence file so `ReadFile` starting at offset 0 never collides with the lock.
const PRESENCE_LOCK_OFFSET_HIGH: u32 = 0x7FFF_FFFF;

/// Win32 `ERROR_LOCK_VIOLATION` (33), returned by `LockFileEx` with `LOCKFILE_FAIL_IMMEDIATELY`
/// when another handle holds a conflicting lock on the sentinel byte.
const ERROR_LOCK_VIOLATION: i32 = 33;

fn presence_overlapped() -> OVERLAPPED {
    OVERLAPPED {
        Internal: 0,
        InternalHigh: 0,
        Anonymous: OVERLAPPED_0 {
            Anonymous: OVERLAPPED_0_0 {
                Offset: 0,
                OffsetHigh: PRESENCE_LOCK_OFFSET_HIGH,
            },
        },
        hEvent: std::ptr::null_mut(),
    }
}

/// Try to acquire a non-blocking exclusive presence lock on the high sentinel byte of `file`.
///
/// Returns `Ok(true)` if acquired, `Ok(false)` if another handle holds a conflicting lock
/// (`ERROR_LOCK_VIOLATION`), or `Err` on any other OS error.
///
/// # Errors
/// Returns the OS error reported by `LockFileEx` other than `ERROR_LOCK_VIOLATION`.
pub fn try_lock_presence_exclusive(file: &File) -> io::Result<bool> {
    let mut overlapped = presence_overlapped();
    // SAFETY: `file` owns a live OS handle for the duration of the synchronous call, and
    // `&mut overlapped` points to a valid, zero-event `OVERLAPPED` struct for the lock offset.
    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle() as HANDLE,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if ok != 0 {
        return Ok(true);
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION) {
        return Ok(false);
    }
    Err(err)
}

/// Try to acquire a non-blocking shared presence lock on the high sentinel byte of `file`.
///
/// Returns `Ok(true)` if acquired, `Ok(false)` if another handle holds an exclusive lock
/// (`ERROR_LOCK_VIOLATION`), or `Err` on any other OS error.
///
/// # Errors
/// Returns the OS error reported by `LockFileEx` other than `ERROR_LOCK_VIOLATION`.
pub fn try_lock_presence_shared(file: &File) -> io::Result<bool> {
    let mut overlapped = presence_overlapped();
    // SAFETY: `file` owns a live OS handle for the duration of the synchronous call, and
    // `&mut overlapped` points to a valid, zero-event `OVERLAPPED` struct for the lock offset.
    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle() as HANDLE,
            LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if ok != 0 {
        return Ok(true);
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION) {
        return Ok(false);
    }
    Err(err)
}

/// Release the presence lock on the high sentinel byte of `file`.
///
/// # Errors
/// Returns the OS error reported by `UnlockFileEx`.
pub fn unlock_presence(file: &File) -> io::Result<()> {
    let mut overlapped = presence_overlapped();
    // SAFETY: `file` owns a live OS handle for the duration of the synchronous call, and
    // `&mut overlapped` points to a valid `OVERLAPPED` struct matching the locked sentinel byte.
    let ok = unsafe { UnlockFileEx(file.as_raw_handle() as HANDLE, 0, 1, 0, &mut overlapped) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;

    #[test]
    fn high_offset_exclusive_lock_blocks_shared_probe_without_blocking_fs_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("presence.lock");
        let holder = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&path)
            .unwrap();
        assert!(try_lock_presence_exclusive(&holder).unwrap());

        // Reading the 0-byte presence file with `fs::read` must succeed (no ERROR_LOCK_VIOLATION).
        let bytes = fs::read(&path).expect("fs::read on locked 0-byte presence file must succeed");
        assert!(bytes.is_empty());

        // A probing handle sees the exclusive lock as busy.
        let probe = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&path)
            .unwrap();
        assert!(!try_lock_presence_shared(&probe).unwrap());

        // After unlock, the shared lock succeeds.
        unlock_presence(&holder).unwrap();
        assert!(try_lock_presence_shared(&probe).unwrap());
        unlock_presence(&probe).unwrap();
    }
}

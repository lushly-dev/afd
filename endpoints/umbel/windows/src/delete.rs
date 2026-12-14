//! Handle-bound deletion on Windows (`SetFileInformationByHandle(FileDispositionInfo)`),
//! deleting the exact opened file or empty directory handle rather than re-resolving a pathname.

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_DISPOSITION_FLAG_DELETE, FILE_DISPOSITION_FLAG_POSIX_SEMANTICS, FILE_DISPOSITION_INFO,
    FILE_DISPOSITION_INFO_EX, FileDispositionInfo, FileDispositionInfoEx,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW, SetFileInformationByHandle,
};

/// Atomically replace `dst` with `src` using `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING |
/// MOVEFILE_WRITE_THROUGH`, ensuring the rename metadata is flushed through to stable storage
/// before returning (unlike `std::fs::rename`, which omits `MOVEFILE_WRITE_THROUGH`).
///
/// # Errors
/// Returns `InvalidInput` if either path contains an interior NUL code unit, or the OS error
/// reported by `MoveFileExW`.
pub fn replace_file_write_through(src: &Path, dst: &Path) -> io::Result<()> {
    let encode_wide_nul = |p: &Path| -> io::Result<Vec<u16>> {
        let mut wide: Vec<u16> = p.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "path contains interior NUL",
            ));
        }
        wide.push(0);
        Ok(wide)
    };
    let src_wide = encode_wide_nul(src)?;
    let dst_wide = encode_wide_nul(dst)?;
    // SAFETY: `src_wide` and `dst_wide` are valid NUL-terminated UTF-16 buffers that outlive the
    // synchronous `MoveFileExW` call.
    let ok = unsafe {
        MoveFileExW(
            src_wide.as_ptr(),
            dst_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Mark the exact file or empty directory referenced by `file` (opened with `DELETE` access and
/// `FILE_FLAG_OPEN_REPARSE_POINT`, without `FILE_SHARE_DELETE`) for deletion on handle close via
/// `SetFileInformationByHandle(FileDispositionInfo)`.
///
/// # Errors
/// Returns the OS error reported by `SetFileInformationByHandle` if the disposition cannot be set
/// (for example `ERROR_DIR_NOT_EMPTY` when deleting a non-empty directory).
pub fn delete_by_handle(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    let size = u32::try_from(std::mem::size_of::<FILE_DISPOSITION_INFO>())
        .map_err(|_| io::Error::other("FILE_DISPOSITION_INFO size overflow"))?;
    // SAFETY: `file` owns a live OS handle for the duration of the call, and `&info` points to
    // valid, properly aligned `FILE_DISPOSITION_INFO` storage of `size` bytes.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as HANDLE,
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast::<c_void>(),
            size,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Mark the exact file referenced by `file` (opened with `DELETE` access and `FILE_SHARE_DELETE`)
/// for immediate POSIX-semantics deletion via `SetFileInformationByHandle(FileDispositionInfoEx)`
/// (`FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS`), so the directory
/// entry disappears as soon as `file` closes even while another handle is open. Falls back to
/// [`delete_by_handle`] (`FileDispositionInfo`) when POSIX semantics are unavailable on the
/// volume or OS version.
///
/// # Errors
/// Returns the OS error if both `FileDispositionInfoEx` and fallback `FileDispositionInfo` fail.
pub fn delete_by_handle_posix(file: &File) -> io::Result<()> {
    const ERROR_INVALID_FUNCTION: i32 = 1;
    const ERROR_NOT_SUPPORTED: i32 = 50;
    const ERROR_INVALID_PARAMETER: i32 = 87;

    let info = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    let size = u32::try_from(std::mem::size_of::<FILE_DISPOSITION_INFO_EX>())
        .map_err(|_| io::Error::other("FILE_DISPOSITION_INFO_EX size overflow"))?;
    // SAFETY: `file` owns a live OS handle for the duration of the call, and `&info` points to
    // valid, properly aligned `FILE_DISPOSITION_INFO_EX` storage of `size` bytes.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as HANDLE,
            FileDispositionInfoEx,
            std::ptr::from_ref(&info).cast::<c_void>(),
            size,
        )
    };
    if ok != 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    if matches!(
        err.raw_os_error(),
        Some(ERROR_INVALID_FUNCTION | ERROR_NOT_SUPPORTED | ERROR_INVALID_PARAMETER)
    ) {
        return delete_by_handle(file);
    }
    Err(err)
}

#[cfg(test)]
mod tests {
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt as _;

    use super::{delete_by_handle, replace_file_write_through};

    const FILE_READ_ATTRIBUTES_AND_DELETE: u32 = 0x0000_0080 | 0x0001_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const ERROR_DIR_NOT_EMPTY: i32 = 145;

    #[test]
    fn replace_file_write_through_creates_and_replaces_atomically() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dst = dir.path().join("marker.json");
        let tmp1 = dir.path().join(".marker.1.tmp");
        fs::write(&tmp1, b"first").expect("write tmp1");
        replace_file_write_through(&tmp1, &dst).expect("publish first marker");
        assert!(!tmp1.exists());
        assert_eq!(fs::read(&dst).expect("read dst 1"), b"first");

        let tmp2 = dir.path().join(".marker.2.tmp");
        fs::write(&tmp2, b"second").expect("write tmp2");
        replace_file_write_through(&tmp2, &dst).expect("replace marker");
        assert!(!tmp2.exists());
        assert_eq!(fs::read(&dst).expect("read dst 2"), b"second");
    }

    #[test]
    fn delete_by_handle_deletes_file_and_empty_dir_and_refuses_non_empty_dir() {
        let dir = tempfile::tempdir().expect("tempdir");

        // 1. Regular file deletion via verified handle.
        let file_path = dir.path().join("target.bin");
        fs::write(&file_path, b"payload").expect("write target");
        let fh = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES_AND_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(0x0000_0001)
            .open(&file_path)
            .expect("open target");
        delete_by_handle(&fh).expect("delete file by handle");
        drop(fh);
        assert!(!file_path.exists(), "file must be deleted on handle close");

        // 2. Non-empty directory must fail with ERROR_DIR_NOT_EMPTY and remain intact.
        let sub = dir.path().join("subdir");
        fs::create_dir(&sub).expect("mkdir subdir");
        let child = sub.join("keep.txt");
        fs::write(&child, b"keep").expect("write child");
        let dh = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES_AND_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(0x0000_0001 | 0x0000_0002)
            .open(&sub)
            .expect("open non-empty subdir");
        let err = delete_by_handle(&dh).expect_err("non-empty dir must fail");
        assert!(
            err.kind() == std::io::ErrorKind::DirectoryNotEmpty
                || err.raw_os_error() == Some(ERROR_DIR_NOT_EMPTY),
            "expected ERROR_DIR_NOT_EMPTY, got {err:?}"
        );
        drop(dh);
        assert!(sub.is_dir() && child.is_file());

        // 3. Empty directory deletion via verified handle.
        fs::remove_file(&child).expect("remove child");
        let dh2 = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES_AND_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(0x0000_0001 | 0x0000_0002)
            .open(&sub)
            .expect("open empty subdir");
        delete_by_handle(&dh2).expect("delete empty dir by handle");
        drop(dh2);
        assert!(!sub.exists(), "empty dir must be deleted on handle close");
    }
}

//! Open-handle file identity on Windows (`GetFileInformationByHandle`), analogous to POSIX
//! `(st_dev, st_ino)` for detecting atomic file replacements on NTFS (#3738).

#![allow(unsafe_code)]

use std::fs::File;
use std::io;
use std::mem::MaybeUninit;
use std::os::windows::io::AsRawHandle;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO, FileIdInfo, GetFileInformationByHandle,
    GetFileInformationByHandleEx,
};

/// Return `(volume_serial_number, file_index)` for an open [`File`] handle via
/// `GetFileInformationByHandle`.
///
/// The pair identifies the underlying NTFS file object rather than its path, so atomically
/// renaming a newly created file over the same path produces a distinct `file_index` even when
/// byte length and timestamps match.
///
/// # Errors
/// Returns the OS error reported by `GetFileInformationByHandle` if the handle cannot be queried.
pub fn file_id(file: &File) -> io::Result<(u64, u64)> {
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    // SAFETY: `file` owns a live OS handle for the duration of the call, and `info.as_mut_ptr()`
    // points to valid, properly aligned writable storage for `BY_HANDLE_FILE_INFORMATION`.
    let ok =
        unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, info.as_mut_ptr()) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `GetFileInformationByHandle` returned non-zero, initializing `info`.
    let info = unsafe { info.assume_init() };
    let volume = u64::from(info.dwVolumeSerialNumber);
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((volume, index))
}

/// Return `(volume_serial_number, file_id)` for an open [`File`] handle via
/// `GetFileInformationByHandleEx(FileIdInfo)`: the 64-bit volume serial number and the 128-bit
/// file id, which is unique on ReFS (a Dev Drive) as well as NTFS, where [`file_id`]'s 64-bit
/// index may not be on ReFS.
///
/// # Errors
/// Returns the OS error reported by `GetFileInformationByHandleEx` if the handle cannot be
/// queried.
pub fn file_id_128(file: &File) -> io::Result<(u64, u128)> {
    let mut info = MaybeUninit::<FILE_ID_INFO>::zeroed();
    let size = u32::try_from(std::mem::size_of::<FILE_ID_INFO>()).map_err(io::Error::other)?;
    // SAFETY: `file` owns a live OS handle for the duration of the call, and `info.as_mut_ptr()`
    // points to valid, properly aligned writable storage of `size` bytes for `FILE_ID_INFO`, the
    // structure `FileIdInfo` fills.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            FileIdInfo,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `GetFileInformationByHandleEx` returned non-zero, initializing `info`.
    let info = unsafe { info.assume_init() };
    Ok((
        info.VolumeSerialNumber,
        u128::from_le_bytes(info.FileId.Identifier),
    ))
}

#[cfg(test)]
mod tests {
    use std::fs::{self, File};

    use super::{file_id, file_id_128};

    #[test]
    fn file_id_matches_for_same_file_and_changes_on_atomic_swap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("events.jsonl");
        let swap = dir.path().join("events.jsonl.swap");
        fs::write(&target, b"same-length-body-a").expect("write target");

        let first = File::open(&target).expect("open first");
        let second = File::open(&target).expect("open second");
        let id1 = file_id(&first).expect("id1");
        let id2 = file_id(&second).expect("id2");
        assert_eq!(id1, id2);
        let long1 = file_id_128(&first).expect("long id1");
        assert_eq!(long1, file_id_128(&second).expect("long id2"));
        drop(first);
        drop(second);

        fs::write(&swap, b"same-length-body-b").expect("write swap");
        fs::rename(&swap, &target).expect("rename swap over target");

        let replaced = File::open(&target).expect("open replaced");
        let id3 = file_id(&replaced).expect("id3");
        assert_ne!(long1, file_id_128(&replaced).expect("long id3"));
        assert_ne!(
            id1, id3,
            "replaced file must have a distinct NTFS file index"
        );
    }
}

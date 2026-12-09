//! Open-handle file identity on Windows, analogous to POSIX `(st_dev, st_ino)` for detecting a
//! file replaced at its path (#3738).
//!
//! The identity is `GetFileInformationByHandleEx(FileIdInfo)`'s 64-bit volume serial number and
//! 128-bit file id. `GetFileInformationByHandle`'s 64-bit `nFileIndex` is not used: Microsoft
//! documents that on ReFS, the file system of a Dev Drive, two files can report the same one, so a
//! replacement could compare equal to the file it replaced (#4588).

#![allow(unsafe_code)]

use std::fs::File;
use std::io;
use std::mem::MaybeUninit;
use std::os::windows::io::{AsHandle, AsRawHandle};

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx,
};

/// Return an open [`File`]'s identity as the `(i128, i128)` pair the host compares, the same shape
/// as POSIX `(st_dev, st_ino)` there: [`file_id_128`]'s volume serial number, and its 128-bit file
/// id with the same bits. Every check for a file replaced at its path uses this.
///
/// On NTFS the 128-bit id is the 64-bit file reference number with zero high bits, so the second
/// value equals the old 64-bit index there; the volume serial number is the full 64-bit one.
///
/// # Errors
/// Returns the OS error reported by `GetFileInformationByHandleEx` if the handle cannot be
/// queried.
pub fn file_identity(file: &File) -> io::Result<(i128, i128)> {
    let (volume, id) = file_id_128(file)?;
    Ok((i128::from(volume), id.cast_signed()))
}

/// Return `(volume_serial_number, file_id)` for an open handle, a [`File`] or one borrowed, via
/// `GetFileInformationByHandleEx(FileIdInfo)`: the 64-bit volume serial number and the 128-bit
/// file id, which is unique on ReFS (a Dev Drive) as well as NTFS.
///
/// # Errors
/// Returns the OS error reported by `GetFileInformationByHandleEx` if the handle cannot be
/// queried.
pub fn file_id_128(file: impl AsHandle) -> io::Result<(u64, u128)> {
    let mut info = MaybeUninit::<FILE_ID_INFO>::zeroed();
    let size = u32::try_from(std::mem::size_of::<FILE_ID_INFO>()).map_err(io::Error::other)?;
    // SAFETY: `file` is a live OS handle for the duration of the call, and `info.as_mut_ptr()`
    // points to valid, properly aligned writable storage of `size` bytes for `FILE_ID_INFO`, the
    // structure `FileIdInfo` fills.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_handle().as_raw_handle() as HANDLE,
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

    use super::{file_id_128, file_identity};

    #[test]
    fn file_identity_matches_for_same_file_and_changes_on_atomic_swap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("events.jsonl");
        let swap = dir.path().join("events.jsonl.swap");
        fs::write(&target, b"same-length-body-a").expect("write target");

        let first = File::open(&target).expect("open first");
        let second = File::open(&target).expect("open second");
        let id1 = file_identity(&first).expect("id1");
        assert_eq!(id1, file_identity(&second).expect("id2"));
        let long1 = file_id_128(&first).expect("long id1");
        assert_eq!(long1, file_id_128(&second).expect("long id2"));
        // The pair the host compares carries every bit of the 128-bit id.
        assert_eq!(id1, (i128::from(long1.0), long1.1.cast_signed()));
        drop(first);
        drop(second);

        fs::write(&swap, b"same-length-body-b").expect("write swap");
        fs::rename(&swap, &target).expect("rename swap over target");

        let replaced = File::open(&target).expect("open replaced");
        assert_ne!(long1, file_id_128(&replaced).expect("long id3"));
        assert_ne!(
            id1,
            file_identity(&replaced).expect("id3"),
            "a replaced file must have a distinct identity"
        );
    }
}

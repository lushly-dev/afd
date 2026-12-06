//! Symlink-safe, identity-verified local state cleanup and interrupted-staging crash recovery for
//! `store-move --state` (phase 6 specification, section 6.4).

use umbel_store::StoreError;

/// Prefix used for private `0700` staging directories created by [`safe_unlink_verified_in_dir`].
#[cfg(unix)]
const UNLINK_STAGE_PREFIX: &str = ".umbel-unlink-";

#[cfg(windows)]
fn pin_dir_windows(
    dir: &std::path::Path,
    label: &str,
) -> Result<Option<std::fs::File>, StoreError> {
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT without FILE_SHARE_DELETE
    // pins this parent directory against rename/replace/delete while the handle is held.
    let handle = match std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x0200_0000 | 0x0020_0000)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .open(dir)
    {
        Ok(h) => h,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(StoreError::Io(format!("pin `{label}`: {e}"))),
    };
    let meta = handle
        .metadata()
        .map_err(|e| StoreError::Io(format!("metadata `{label}`: {e}")))?;
    // FILE_ATTRIBUTE_REPARSE_POINT = 0x0400.
    if (meta.file_attributes() & 0x0400) != 0 || !meta.is_dir() {
        return Err(StoreError::Invalid(format!(
            "refusing to traverse symlink or non-directory `{label}`"
        )));
    }
    Ok(Some(handle))
}

/// SQLite's Windows VFS (`winLock`) acquires mandatory `LockFileEx` byte-range locks on the
/// 512-byte region `[PENDING_BYTE, SHARED_FIRST + SHARED_SIZE)` = `[0x4000_0000, 0x4000_0200)`
/// (the SQLite lock-byte page, which SQLite's file format never uses to store database data).
/// Skipping only these 512 bytes when hashing a frozen SQLite file lets snapshotting succeed on
/// databases larger than 1 GiB while still binding exact file length, the page-1 change counter,
/// and every data byte before and after the lock-byte range.
#[cfg(any(windows, test))]
const SQLITE_WIN_LOCK_BYTE_START: u64 = 0x4000_0000;
#[cfg(any(windows, test))]
const SQLITE_WIN_LOCK_BYTE_END: u64 = 0x4000_0200;

/// Snapshot of an exclusively frozen SQLite database on Windows taken after
/// `prepare_clean_close_for_verified_delete()` while still holding SQLite's `EXCLUSIVE` lock,
/// binding the NTFS `(volume_serial, file_index)` and exact full-file SHA-256 (skipping only
/// SQLite's unused 512-byte lock-byte region `[0x4000_0000, 0x4000_0200)`) so cleanup rejects any
/// waiting writer that holds the file open or commits in-place after the freeze handle closes.
#[cfg(windows)]
#[derive(Debug, Clone)]
pub struct WindowsFrozenSqliteSnapshot {
    /// Path relative to `state/` (e.g. `"shared/nonces.sqlite3"`).
    pub rel: String,
    /// NTFS `(volume_serial, file_index)` captured while frozen.
    pub file_id: (i128, i128),
    /// Lowercase hex SHA-256 digest of the checkpointed `MEMORY`-mode SQLite file while frozen.
    pub sha256: String,
    /// Optional NTFS `(volume_serial, file_index)` of `{rel}-shm` captured while the main DB was
    /// exclusively frozen (`None` if no `-shm` existed at snapshot time; B3).
    pub shm_file_id: Option<(i128, i128)>,
}

#[cfg(any(windows, test))]
fn sha256_file_handle_skipping_range(
    file: &mut std::fs::File,
    label: &str,
    skip_start: u64,
    skip_end: u64,
) -> Result<String, StoreError> {
    use sha2::{Digest as _, Sha256};
    use std::io::{Read as _, Seek as _};

    let len = file
        .metadata()
        .map_err(|e| StoreError::Io(format!("metadata `{label}`: {e}")))?
        .len();
    let mut hasher = Sha256::new();
    hasher.update(b"umbel-win-sqlite-snap/1\0");
    hasher.update(len.to_be_bytes());

    let mut read_region = |start: u64, end: u64| -> Result<(), StoreError> {
        if start >= end {
            return Ok(());
        }
        file.seek(std::io::SeekFrom::Start(start))
            .map_err(|e| StoreError::Io(format!("seek `{label}` to {start}: {e}")))?;
        let mut remaining = end - start;
        let mut buf = [0u8; 64 * 1024];
        while remaining > 0 {
            let to_read = usize::try_from(remaining.min(buf.len() as u64)).unwrap_or(buf.len());
            let n = file
                .read(&mut buf[..to_read])
                .map_err(|e| StoreError::Io(format!("read `{label}`: {e}")))?;
            if n == 0 {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "refusing to unlink `{label}`: file truncated during snapshot verification"
                    )),
                });
            }
            hasher.update(&buf[..n]);
            remaining -= n as u64;
        }
        Ok(())
    };

    read_region(0, len.min(skip_start))?;
    if len > skip_end {
        read_region(skip_end, len)?;
    }
    Ok(crate::seal::encode_hex(&hasher.finalize()))
}

#[cfg(windows)]
fn sha256_file_handle(file: &mut std::fs::File, label: &str) -> Result<String, StoreError> {
    sha256_file_handle_skipping_range(
        file,
        label,
        SQLITE_WIN_LOCK_BYTE_START,
        SQLITE_WIN_LOCK_BYTE_END,
    )
}

#[cfg(windows)]
fn verify_sqlite_sidecars_absent_windows(
    parent_dir: &std::path::Path,
    leaf: &str,
    rel: &str,
) -> Result<(), StoreError> {
    for suffix in ["-wal", "-journal"] {
        let sc = parent_dir.join(format!("{leaf}{suffix}"));
        match std::fs::symlink_metadata(&sc) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "refusing to unlink `{rel}`: unexpected SQLite sidecar `{rel}{suffix}` present"
                    )),
                });
            }
            Err(e) => {
                return Err(StoreError::Io(format!("stat `{rel}{suffix}`: {e}")));
            }
        }
    }
    Ok(())
}

/// Capture the NTFS file identity and full-file SHA-256 (skipping SQLite's unused 512-byte
/// lock-byte range `[0x4000_0000, 0x4000_0200)`) of a checkpointed `MEMORY`-mode SQLite database
/// on Windows while its `SqliteWriteFreeze` still holds SQLite's `EXCLUSIVE` lock.
///
/// # Errors
/// [`StoreError::Invalid`] if `rel` traverses a symlink; [`StoreError::Conflict`] if the file
/// identity changed or `-wal`/`-journal` sidecars are still present; [`StoreError::Io`] on I/O error.
#[cfg(windows)]
pub fn capture_windows_sqlite_snapshot(
    root: &std::path::Path,
    rel: &str,
    expected_id: (i128, i128),
) -> Result<WindowsFrozenSqliteSnapshot, StoreError> {
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};

    let parts = validate_relative_components(rel)?;
    let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
    let mut pinned_dirs = Vec::with_capacity(parents.len() + 1);
    let mut cur = root.to_path_buf();
    let Some(root_h) = pin_dir_windows(&cur, &cur.display().to_string())? else {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state root disappeared before snapshotting `{rel}`"
            )),
        });
    };
    pinned_dirs.push(root_h);
    for seg in parents {
        cur.push(seg);
        let Some(dir_h) = pin_dir_windows(&cur, seg)? else {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "parent directory disappeared before snapshotting `{rel}`"
                )),
            });
        };
        pinned_dirs.push(dir_h);
    }
    verify_sqlite_sidecars_absent_windows(&cur, leaf, rel)?;
    let file_path = cur.join(leaf);
    // FILE_READ_DATA | FILE_READ_ATTRIBUTES + full sharing while our own SqliteWriteFreeze holds
    // SQLite's EXCLUSIVE lock on `file_path`.
    const FILE_READ_DATA_AND_ATTRS: u32 = 0x0000_0001 | 0x0000_0080;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const SHARE_ALL: u32 = 0x0000_0001 | 0x0000_0002 | 0x0000_0004;
    let mut handle = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_DATA_AND_ATTRS)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(SHARE_ALL)
        .open(&file_path)
        .map_err(|e| StoreError::Io(format!("open `{rel}` for frozen snapshot: {e}")))?;
    let meta = handle
        .metadata()
        .map_err(|e| StoreError::Io(format!("metadata `{rel}`: {e}")))?;
    if (meta.file_attributes() & 0x0400) != 0 || !meta.is_file() {
        return Err(StoreError::Invalid(format!(
            "refusing to snapshot symlink or non-regular file `{rel}`"
        )));
    }
    let (vol, idx) = umbel_windows::file_id::file_id(&handle)
        .map_err(|e| StoreError::Io(format!("file_id `{rel}`: {e}")))?;
    let actual_id = (i128::from(vol), i128::from(idx));
    if actual_id != expected_id {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "refusing to snapshot `{rel}`: file identity changed while frozen"
            )),
        });
    }
    let sha256 = sha256_file_handle(&mut handle, rel)?;
    // Capture any existing `-shm` file identity while our EXCLUSIVE freeze and open DB handle
    // still pin this exact database so cleanup never deletes a replacement `-shm` by path (B3).
    let shm_rel = format!("{rel}-shm");
    let shm_path = cur.join(format!("{leaf}-shm"));
    const FILE_READ_ATTRIBUTES: u32 = 0x0000_0080;
    let shm_file_id = match std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(SHARE_ALL)
        .open(&shm_path)
    {
        Ok(shm_h) => {
            let shm_meta = shm_h
                .metadata()
                .map_err(|e| StoreError::Io(format!("metadata `{shm_rel}`: {e}")))?;
            if (shm_meta.file_attributes() & 0x0400) != 0 || !shm_meta.is_file() {
                return Err(StoreError::Invalid(format!(
                    "refusing to snapshot symlink or non-regular file `{shm_rel}`"
                )));
            }
            let (sv, si) = umbel_windows::file_id::file_id(&shm_h)
                .map_err(|e| StoreError::Io(format!("file_id `{shm_rel}`: {e}")))?;
            Some((i128::from(sv), i128::from(si)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(StoreError::Io(format!(
                "open `{shm_rel}` for snapshot: {e}"
            )));
        }
    };
    drop(handle);
    drop(pinned_dirs);
    Ok(WindowsFrozenSqliteSnapshot {
        rel: rel.to_owned(),
        file_id: actual_id,
        sha256,
        shm_file_id,
    })
}

/// Delete a verified SQLite database on Windows immediately after closing its `SqliteWriteFreeze`:
/// opens the file with `FILE_SHARE_READ` ONLY (rejecting any concurrent writer with
/// `ERROR_SHARING_VIOLATION` -> `Conflict`), verifies `-wal`/`-journal` remain absent, verifies
/// both the NTFS file identity AND the full-file SHA-256 digest through that exact open handle
/// (catching any waiting writer that committed in-place and closed after the freeze dropped), and
/// marks THAT EXACT HANDLE for deletion via `SetFileInformationByHandle(FileDispositionInfo)`.
///
/// # Errors
/// [`StoreError::Conflict`] if another writer holds the file open, created sidecars, replaced the
/// file, or committed in-place after the freeze dropped; [`StoreError::Invalid`] on symlink/path
/// error; [`StoreError::Io`] on other OS errors.
#[cfg(windows)]
pub fn safe_unlink_verified_windows_sqlite_file(
    root: &std::path::Path,
    snap: &WindowsFrozenSqliteSnapshot,
) -> Result<(), StoreError> {
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};

    let rel = snap.rel.as_str();
    let parts = validate_relative_components(rel)?;
    let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
    let mut pinned_dirs = Vec::with_capacity(parents.len() + 1);
    let mut cur = root.to_path_buf();
    let Some(root_h) = pin_dir_windows(&cur, &cur.display().to_string())? else {
        return Ok(());
    };
    pinned_dirs.push(root_h);
    for seg in parents {
        cur.push(seg);
        let Some(dir_h) = pin_dir_windows(&cur, seg)? else {
            return Ok(());
        };
        pinned_dirs.push(dir_h);
    }
    let file_path = cur.join(leaf);
    const FILE_READ_DATA_ATTRS_DELETE: u32 = 0x0000_0001 | 0x0000_0080 | 0x0001_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    let mut leaf_handle = match std::fs::OpenOptions::new()
        .access_mode(FILE_READ_DATA_ATTRS_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ)
        .open(&file_path)
    {
        Ok(h) => h,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e)
            if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION)
                || e.kind() == std::io::ErrorKind::PermissionDenied =>
        {
            return Err(StoreError::Conflict {
                current: Some(format!(
                    "refusing to unlink `{rel}`: another writer holds the SQLite database open ({e})"
                )),
            });
        }
        Err(e) => {
            if let Ok(m) = std::fs::symlink_metadata(&file_path)
                && (m.file_type().is_symlink() || !m.is_file())
            {
                return Err(StoreError::Invalid(format!(
                    "refusing to unlink non-regular file `{rel}`"
                )));
            }
            return Err(StoreError::Io(format!("open `{rel}` for delete: {e}")));
        }
    };
    let meta = leaf_handle
        .metadata()
        .map_err(|e| StoreError::Io(format!("metadata `{rel}`: {e}")))?;
    if (meta.file_attributes() & 0x0400) != 0 || !meta.is_file() {
        return Err(StoreError::Invalid(format!(
            "refusing to unlink symlink or non-regular file `{rel}`"
        )));
    }
    // Check sidecars AFTER holding our write-excluding `FILE_SHARE_READ` handle on the main DB so
    // any waiting writer that opened/committed a WAL or rollback journal is caught before deletion.
    verify_sqlite_sidecars_absent_windows(&cur, leaf, rel)?;
    let (vol, idx) = umbel_windows::file_id::file_id(&leaf_handle)
        .map_err(|e| StoreError::Io(format!("file_id `{rel}`: {e}")))?;
    if (i128::from(vol), i128::from(idx)) != snap.file_id {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "refusing to unlink `{rel}`: file identity changed after SQLite freeze"
            )),
        });
    }
    let actual_sha256 = sha256_file_handle(&mut leaf_handle, rel)?;
    if actual_sha256 != snap.sha256 {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "refusing to unlink `{rel}`: SQLite database bytes changed after freeze (waiting writer committed); local state preserved"
            )),
        });
    }
    let del_res = umbel_windows::delete::delete_by_handle(&leaf_handle)
        .map_err(|e| StoreError::Io(format!("delete handle `{rel}`: {e}")));
    drop(leaf_handle);
    drop(pinned_dirs);
    del_res?;
    if let Some(shm_id) = snap.shm_file_id {
        safe_unlink_verified_in_dir(root, &format!("{rel}-shm"), Some(shm_id))?;
    }
    Ok(())
}

/// Safely unlink a regular file `rel` relative to `root` without following symlinks on `root` or
/// any intermediate directory or leaf component (`openat(O_NOFOLLOW | O_DIRECTORY)` + `unlinkat`
/// on Unix; pinned parent directory handles + handle-bound deletion on Windows). Returns `Ok(())`
/// if the file or any intermediate directory is already absent.
///
/// # Errors
/// [`StoreError::Invalid`] if `rel` is invalid or any component is a symlink or non-regular file;
/// [`StoreError::Io`] on OS error.
pub fn safe_unlink_in_dir(root: &std::path::Path, rel: &str) -> Result<(), StoreError> {
    safe_unlink_verified_in_dir(root, rel, None)
}

/// Safely unlink a regular file `rel` relative to `root` while additionally asserting that the
/// file selected for deletion still matches `expected_inode` (`(st_dev, st_ino)` on Unix or
/// `(volume_serial, file_index)` on Windows), refusing with [`StoreError::Conflict`] if the file
/// was replaced after verification.
///
/// # Errors
/// [`StoreError::Invalid`] if `rel` is invalid or any component is a symlink or non-regular file;
/// [`StoreError::Conflict`] if `expected_inode` is `Some` and does not match the leaf's identity;
/// [`StoreError::Io`] on OS error.
pub fn safe_unlink_verified_in_dir(
    root: &std::path::Path,
    rel: &str,
    expected_inode: Option<(i128, i128)>,
) -> Result<(), StoreError> {
    let parts = validate_relative_components(rel)?;
    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, CWD, FileType, Mode, OFlags, openat, statat, unlinkat};
        use rustix::io::Errno;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut cur = match openat(CWD, root, dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(()),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to unlink under symlink or non-directory `{}`",
                    root.display()
                )));
            }
            Err(err) => {
                return Err(StoreError::Io(format!("open {}: {err}", root.display())));
            }
        };
        let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
        for seg in parents {
            cur = match openat(&cur, *seg, dir_flags, Mode::empty()) {
                Ok(fd) => fd,
                Err(Errno::NOENT) => return Ok(()),
                Err(Errno::LOOP | Errno::NOTDIR) => {
                    return Err(StoreError::Invalid(format!(
                        "refusing to traverse symlink or non-directory `{seg}` while unlinking `{rel}`"
                    )));
                }
                Err(err) => {
                    return Err(StoreError::Io(format!(
                        "open parent `{seg}` for `{rel}`: {err}"
                    )));
                }
            };
        }
        let st = match statat(&cur, leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => st,
            Err(Errno::NOENT) => return Ok(()),
            Err(err) => return Err(StoreError::Io(format!("stat `{rel}`: {err}"))),
        };
        if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
            return Err(StoreError::Invalid(format!(
                "refusing to unlink non-regular file `{rel}`"
            )));
        }
        if let Some((want_dev, want_ino)) = expected_inode {
            let got = (i128::from(st.st_dev), i128::from(st.st_ino));
            if got != (want_dev, want_ino) {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "refusing to unlink `{rel}`: file identity changed after verification"
                    )),
                });
            }
            return stage_and_unlink_verified(&cur, leaf, rel, (want_dev, want_ino));
        }
        match unlinkat(&cur, leaf, AtFlags::empty()) {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(err) => Err(StoreError::Io(format!("unlink `{rel}`: {err}"))),
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};

        let mut pinned_dirs: Vec<std::fs::File> = Vec::with_capacity(parts.len());
        let Some(root_pin) = pin_dir_windows(root, &root.display().to_string())? else {
            return Ok(());
        };
        pinned_dirs.push(root_pin);
        let mut cur = root.to_path_buf();
        let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
        for seg in parents {
            cur.push(seg);
            let Some(dir_pin) = pin_dir_windows(&cur, seg)? else {
                return Ok(());
            };
            pinned_dirs.push(dir_pin);
        }
        cur.push(leaf);
        // Open the leaf with FILE_READ_ATTRIBUTES | DELETE (0x0080 | 0x0001_0000),
        // FILE_FLAG_OPEN_REPARSE_POINT (0x0020_0000), and share_mode(FILE_SHARE_READ) (blocks
        // concurrent write/rename/delete while tolerating read-only scanners) while every parent
        // directory stays pinned. Verify the opened handle directly and delete THAT EXACT HANDLE
        // via SetFileInformationByHandle(FileDispositionInfo).
        const FILE_READ_ATTRIBUTES_AND_DELETE: u32 = 0x0000_0080 | 0x0001_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        let leaf_handle = match std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES_AND_DELETE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ)
            .open(&cur)
        {
            Ok(h) => h,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                if let Ok(m) = std::fs::symlink_metadata(&cur)
                    && (m.file_type().is_symlink() || !m.is_file())
                {
                    return Err(StoreError::Invalid(format!(
                        "refusing to unlink non-regular file `{rel}`"
                    )));
                }
                return Err(StoreError::Io(format!("open `{rel}` for delete: {e}")));
            }
        };
        let meta = leaf_handle
            .metadata()
            .map_err(|e| StoreError::Io(format!("metadata `{rel}`: {e}")))?;
        if (meta.file_attributes() & 0x0400) != 0 || !meta.is_file() {
            return Err(StoreError::Invalid(format!(
                "refusing to unlink symlink or non-regular file `{rel}`"
            )));
        }
        if let Some((want_vol, want_idx)) = expected_inode {
            let (vol, idx) = umbel_windows::file_id::file_id(&leaf_handle)
                .map_err(|e| StoreError::Io(format!("file_id `{rel}`: {e}")))?;
            if (i128::from(vol), i128::from(idx)) != (want_vol, want_idx) {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "refusing to unlink `{rel}`: file identity changed after verification"
                    )),
                });
            }
        }
        let del_res = umbel_windows::delete::delete_by_handle(&leaf_handle)
            .map_err(|e| StoreError::Io(format!("delete handle `{rel}`: {e}")));
        drop(leaf_handle);
        drop(pinned_dirs);
        del_res
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        let _ = expected_inode;
        let mut cur = root.to_path_buf();
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if !m.file_type().is_symlink() && m.is_dir() => {}
            Ok(_) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to unlink under symlink or non-directory `{}`",
                    root.display()
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(StoreError::Io(format!("stat {}: {e}", root.display()))),
        }
        let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
        for seg in parents {
            cur.push(seg);
            match std::fs::symlink_metadata(&cur) {
                Ok(m) if !m.file_type().is_symlink() && m.is_dir() => {}
                Ok(_) => {
                    return Err(StoreError::Invalid(format!(
                        "refusing to traverse symlink or non-directory `{seg}` while unlinking `{rel}`"
                    )));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(StoreError::Io(format!("stat `{rel}`: {e}"))),
            }
        }
        cur.push(leaf);
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if !m.file_type().is_symlink() && m.is_file() => {
                std::fs::remove_file(&cur)
                    .map_err(|e| StoreError::Io(format!("remove `{rel}`: {e}")))?;
                Ok(())
            }
            Ok(_) => Err(StoreError::Invalid(format!(
                "refusing to unlink non-regular file `{rel}`"
            ))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(StoreError::Io(format!("stat `{rel}`: {e}"))),
        }
    }
}

/// Safely remove an empty directory `rel` relative to `root` without following symlinks on `root`
/// or any intermediate component. Silently succeeds if already absent or non-empty.
///
/// # Errors
/// [`StoreError::Invalid`] if `rel` is invalid or traverses a symlink; [`StoreError::Io`] on OS error.
pub fn safe_rmdir_if_empty_in_dir(root: &std::path::Path, rel: &str) -> Result<(), StoreError> {
    let parts = validate_relative_components(rel)?;
    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, CWD, FileType, Mode, OFlags, openat, statat, unlinkat};
        use rustix::io::Errno;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut cur = match openat(CWD, root, dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(()),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to remove directory under symlink `{}`",
                    root.display()
                )));
            }
            Err(err) => return Err(StoreError::Io(format!("open {}: {err}", root.display()))),
        };
        let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
        for seg in parents {
            cur = match openat(&cur, *seg, dir_flags, Mode::empty()) {
                Ok(fd) => fd,
                Err(Errno::NOENT) => return Ok(()),
                Err(Errno::LOOP | Errno::NOTDIR) => {
                    return Err(StoreError::Invalid(format!(
                        "refusing to traverse symlink `{seg}` while pruning `{rel}`"
                    )));
                }
                Err(err) => return Err(StoreError::Io(format!("open `{seg}`: {err}"))),
            };
        }
        let st = match statat(&cur, leaf, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(st) => st,
            Err(Errno::NOENT) => return Ok(()),
            Err(err) => return Err(StoreError::Io(format!("stat `{rel}`: {err}"))),
        };
        if FileType::from_raw_mode(st.st_mode) != FileType::Directory {
            return Ok(());
        }
        match unlinkat(&cur, leaf, AtFlags::REMOVEDIR) {
            Ok(()) | Err(Errno::NOENT | Errno::NOTEMPTY | Errno::EXIST) => Ok(()),
            Err(err) => Err(StoreError::Io(format!("rmdir `{rel}`: {err}"))),
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};

        let mut pinned_dirs: Vec<std::fs::File> = Vec::with_capacity(parts.len());
        let Some(root_pin) = pin_dir_windows(root, &root.display().to_string())? else {
            return Ok(());
        };
        pinned_dirs.push(root_pin);
        let mut cur = root.to_path_buf();
        let (parents, leaf) = (&parts[..parts.len() - 1], parts[parts.len() - 1]);
        for seg in parents {
            cur.push(seg);
            let Some(dir_pin) = pin_dir_windows(&cur, seg)? else {
                return Ok(());
            };
            pinned_dirs.push(dir_pin);
        }
        cur.push(leaf);
        const FILE_READ_ATTRIBUTES_AND_DELETE: u32 = 0x0000_0080 | 0x0001_0000;
        const FILE_FLAG_BACKUP_AND_OPEN_REPARSE: u32 = 0x0200_0000 | 0x0020_0000;
        const ERROR_DIR_NOT_EMPTY: i32 = 145;
        let leaf_dir = match std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES_AND_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_AND_OPEN_REPARSE)
            .share_mode(0x0000_0001 | 0x0000_0002)
            .open(&cur)
        {
            Ok(h) => h,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(StoreError::Io(format!("open dir `{rel}`: {e}"))),
        };
        let meta = leaf_dir
            .metadata()
            .map_err(|e| StoreError::Io(format!("metadata `{rel}`: {e}")))?;
        if (meta.file_attributes() & 0x0400) != 0 || !meta.is_dir() {
            drop(leaf_dir);
            drop(pinned_dirs);
            return Ok(());
        }
        let res = match umbel_windows::delete::delete_by_handle(&leaf_dir) {
            Ok(()) => Ok(()),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound
                        | std::io::ErrorKind::DirectoryNotEmpty
                        | std::io::ErrorKind::AlreadyExists
                ) || e.raw_os_error() == Some(ERROR_DIR_NOT_EMPTY) =>
            {
                Ok(())
            }
            Err(e) => Err(StoreError::Io(format!("rmdir handle `{rel}`: {e}"))),
        };
        drop(leaf_dir);
        drop(pinned_dirs);
        res
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        let mut cur = root.to_path_buf();
        for seg in &parts {
            cur.push(seg);
            match std::fs::symlink_metadata(&cur) {
                Ok(m) if !m.file_type().is_symlink() && m.is_dir() => {}
                Ok(_) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(StoreError::Io(format!("stat `{rel}`: {e}"))),
            }
        }
        match std::fs::remove_dir(&cur) {
            Ok(()) => Ok(()),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound
                        | std::io::ErrorKind::DirectoryNotEmpty
                        | std::io::ErrorKind::AlreadyExists
                ) =>
            {
                Ok(())
            }
            Err(e) => Err(StoreError::Io(format!("rmdir `{rel}`: {e}"))),
        }
    }
}

#[cfg(unix)]
fn stage_and_unlink_verified(
    parent_fd: &rustix::fd::OwnedFd,
    leaf: &str,
    rel: &str,
    expected_inode: (i128, i128),
) -> Result<(), StoreError> {
    use rustix::fs::{
        AtFlags, FileType, Mode, OFlags, linkat, mkdirat, openat, renameat, statat, unlinkat,
    };
    use rustix::io::Errno;

    let mut nonce = [0u8; 8];
    crate::fill_random(&mut nonce)?;
    let stage_name = format!(
        "{UNLINK_STAGE_PREFIX}{}-{}",
        std::process::id(),
        crate::encode_hex(&nonce)
    );
    let stage_mode = Mode::RUSR | Mode::WUSR | Mode::XUSR;
    mkdirat(parent_fd, &stage_name, stage_mode)
        .map_err(|e| StoreError::Io(format!("mkdir staging for `{rel}`: {e}")))?;
    let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let stage_fd = match openat(parent_fd, &stage_name, dir_flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(e) => {
            let _ = unlinkat(parent_fd, &stage_name, AtFlags::REMOVEDIR);
            return Err(StoreError::Io(format!("open staging for `{rel}`: {e}")));
        }
    };
    // Atomically move `leaf` into our private 0700 staging directory under its original filename
    // so (a) no concurrent replacement of `parent_fd/leaf` can alter the object we inspect before
    // unlink, and (b) crash recovery can map the staged file directly back to its receipt entry.
    match renameat(parent_fd, leaf, &stage_fd, leaf) {
        Ok(()) => {}
        Err(Errno::NOENT) => {
            drop(stage_fd);
            let _ = unlinkat(parent_fd, &stage_name, AtFlags::REMOVEDIR);
            return Ok(());
        }
        Err(e) => {
            drop(stage_fd);
            let _ = unlinkat(parent_fd, &stage_name, AtFlags::REMOVEDIR);
            return Err(StoreError::Io(format!("stage `{rel}` for unlink: {e}")));
        }
    }
    let staged_st = match statat(&stage_fd, leaf, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(st) => st,
        Err(e) => {
            return Err(StoreError::Io(format!(
                "stat staged `{rel}` (preserved in `{stage_name}/{leaf}`): {e}"
            )));
        }
    };
    let is_regular = FileType::from_raw_mode(staged_st.st_mode) == FileType::RegularFile;
    let got_inode = (i128::from(staged_st.st_dev), i128::from(staged_st.st_ino));
    if is_regular && got_inode == expected_inode {
        unlinkat(&stage_fd, leaf, AtFlags::empty())
            .map_err(|e| StoreError::Io(format!("unlink staged `{rel}`: {e}")))?;
        drop(stage_fd);
        let _ = unlinkat(parent_fd, &stage_name, AtFlags::REMOVEDIR);
        return Ok(());
    }
    // Mismatch (replacement slipped in between pre-check and `renameat`): NEVER delete the
    // staged object! Attempt non-clobbering `linkat` back to `leaf`; if `leaf` was already
    // populated again, preserve the staged file inside `stage_name/<leaf>` for operator recovery.
    let recovered = match linkat(&stage_fd, leaf, parent_fd, leaf, AtFlags::empty()) {
        Ok(()) => {
            let _ = unlinkat(&stage_fd, leaf, AtFlags::empty());
            drop(stage_fd);
            let _ = unlinkat(parent_fd, &stage_name, AtFlags::REMOVEDIR);
            format!("restored replacement to `{rel}`")
        }
        Err(_) => format!("preserved replacement at `{stage_name}/{leaf}` for recovery"),
    };
    Err(StoreError::Conflict {
        current: Some(format!(
            "refusing to unlink `{rel}`: file identity changed during staging ({recovered})"
        )),
    })
}

/// Recover any interrupted `.umbel-unlink-*` staging directories left behind by a crash during
/// verified Unix cleanup, AFTER the caller has verified the move receipt against PostgreSQL.
///
/// - Uses descriptor-bound `Dir::read_from(&parent_fd)` / `Dir::read_from(&stage_fd)` so every
///   directory listing and filesystem operation acts strictly through `O_NOFOLLOW` handles.
/// - Empty staging directories are removed.
/// - A staged regular file whose `<parent>/<leaf>` belongs to `verified_files` is restored via
///   non-clobbering `linkat` back to `<parent>/<leaf>` (and if `linkat` returns `EEXIST` for a
///   hard link to the exact same `(st_dev, st_ino)` from an interrupted prior recovery, the
///   redundant staged link is removed cleanly).
/// - If `<parent>/<leaf>` is occupied by a distinct file or the staged entry is non-regular or
///   not in `verified_files`, both files are preserved untouched and [`StoreError::Conflict`] is
///   returned.
///
/// Returns `Ok(true)` if any `.sqlite3` file was restored back to its original path (signaling the
/// caller to freeze any missing SQLite stores).
///
/// # Errors
/// [`StoreError::Conflict`] if an unrecoverable or mismatched staged entry is preserved;
/// [`StoreError::Invalid`] if a symlink is encountered; [`StoreError::Io`] on OS error.
pub fn recover_staged_unlinks_in_dir(
    root: &std::path::Path,
    parent_dirs: &[String],
    verified_files: &std::collections::BTreeSet<String>,
) -> Result<bool, StoreError> {
    #[cfg(not(unix))]
    {
        let _ = (root, parent_dirs, verified_files);
        Ok(false)
    }
    #[cfg(unix)]
    {
        use rustix::fs::{
            AtFlags, CWD, Dir, FileType, Mode, OFlags, linkat, openat, statat, unlinkat,
        };
        use rustix::io::Errno;

        let read_dir_names =
            |fd: &rustix::fd::OwnedFd, label: &str| -> Result<Vec<String>, StoreError> {
                let dir_iter = Dir::read_from(fd)
                    .map_err(|e| StoreError::Io(format!("read dir `{label}`: {e}")))?;
                let mut names = Vec::new();
                for entry in dir_iter {
                    let entry =
                        entry.map_err(|e| StoreError::Io(format!("read `{label}` entry: {e}")))?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name == "." || name == ".." {
                        continue;
                    }
                    names.push(name);
                }
                Ok(names)
            };

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let root_fd = match openat(CWD, root, dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(false),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to recover staged unlinks under symlink `{}`",
                    root.display()
                )));
            }
            Err(e) => return Err(StoreError::Io(format!("open {}: {e}", root.display()))),
        };

        let mut restored_sqlite = false;
        for parent_rel in parent_dirs {
            let parent_fd = if parent_rel.is_empty() {
                match openat(&root_fd, ".", dir_flags, Mode::empty()) {
                    Ok(fd) => fd,
                    Err(Errno::NOENT) => continue,
                    Err(e) => return Err(StoreError::Io(format!("open root: {e}"))),
                }
            } else {
                let segs = validate_relative_components(parent_rel)?;
                let mut cur = match openat(&root_fd, segs[0], dir_flags, Mode::empty()) {
                    Ok(fd) => fd,
                    Err(Errno::NOENT) => continue,
                    Err(Errno::LOOP | Errno::NOTDIR) => {
                        return Err(StoreError::Invalid(format!(
                            "refusing symlink `{}` during staged-unlink recovery",
                            segs[0]
                        )));
                    }
                    Err(e) => return Err(StoreError::Io(format!("open `{}`: {e}", segs[0]))),
                };
                let mut missing = false;
                for seg in &segs[1..] {
                    cur = match openat(&cur, *seg, dir_flags, Mode::empty()) {
                        Ok(fd) => fd,
                        Err(Errno::NOENT) => {
                            missing = true;
                            break;
                        }
                        Err(Errno::LOOP | Errno::NOTDIR) => {
                            return Err(StoreError::Invalid(format!(
                                "refusing symlink `{seg}` during staged-unlink recovery"
                            )));
                        }
                        Err(e) => return Err(StoreError::Io(format!("open `{seg}`: {e}"))),
                    };
                }
                if missing {
                    continue;
                }
                cur
            };

            let stage_candidates: Vec<String> = read_dir_names(&parent_fd, parent_rel)?
                .into_iter()
                .filter(|name| name.starts_with(UNLINK_STAGE_PREFIX))
                .collect();
            for stage_name in stage_candidates {
                let stage_st = match statat(&parent_fd, &stage_name, AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(st) => st,
                    Err(Errno::NOENT) => continue,
                    Err(e) => {
                        return Err(StoreError::Io(format!("stat staging `{stage_name}`: {e}")));
                    }
                };
                if FileType::from_raw_mode(stage_st.st_mode) != FileType::Directory {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "unexpected non-directory staging entry `{stage_name}` preserved for recovery"
                        )),
                    });
                }
                let stage_fd = openat(&parent_fd, &stage_name, dir_flags, Mode::empty())
                    .map_err(|e| StoreError::Io(format!("open staging `{stage_name}`: {e}")))?;
                let staged_items = read_dir_names(&stage_fd, &stage_name)?;
                if staged_items.is_empty() {
                    drop(stage_fd);
                    let _ = unlinkat(&parent_fd, &stage_name, AtFlags::REMOVEDIR);
                    continue;
                }
                if staged_items.len() != 1 {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "staging directory `{stage_name}` holds multiple entries; preserved for operator recovery"
                        )),
                    });
                }
                let leaf = &staged_items[0];
                let rel = if parent_rel.is_empty() {
                    leaf.clone()
                } else {
                    format!("{parent_rel}/{leaf}")
                };
                let item_st = statat(&stage_fd, leaf, AtFlags::SYMLINK_NOFOLLOW)
                    .map_err(|e| StoreError::Io(format!("stat staged `{rel}`: {e}")))?;
                if FileType::from_raw_mode(item_st.st_mode) != FileType::RegularFile
                    || !verified_files.contains(&rel)
                {
                    return Err(StoreError::Conflict {
                        current: Some(format!(
                            "staged entry `{stage_name}/{leaf}` is not a verified receipt file; preserved for operator recovery"
                        )),
                    });
                }
                // Restore non-clobberingly back to `parent_fd/leaf`. If `EEXIST` occurs because a
                // prior recovery crashed right between `linkat` and unlinking the staged name,
                // verify both entries share the exact same `(st_dev, st_ino)` before removing the
                // duplicate staged link; preserve both when identities differ.
                match linkat(&stage_fd, leaf, &parent_fd, leaf, AtFlags::empty()) {
                    Ok(()) => {
                        unlinkat(&stage_fd, leaf, AtFlags::empty()).map_err(|e| {
                            StoreError::Io(format!("unlink restored staged `{rel}`: {e}"))
                        })?;
                        drop(stage_fd);
                        let _ = unlinkat(&parent_fd, &stage_name, AtFlags::REMOVEDIR);
                        if rel.ends_with(".sqlite3") {
                            restored_sqlite = true;
                        }
                    }
                    Err(Errno::EXIST) => {
                        let orig_st =
                            statat(&parent_fd, leaf, AtFlags::SYMLINK_NOFOLLOW).map_err(|e| {
                                StoreError::Io(format!(
                                    "stat existing `{rel}` during recovery: {e}"
                                ))
                            })?;
                        let same_regular = FileType::from_raw_mode(orig_st.st_mode)
                            == FileType::RegularFile
                            && (i128::from(orig_st.st_dev), i128::from(orig_st.st_ino))
                                == (i128::from(item_st.st_dev), i128::from(item_st.st_ino));
                        if same_regular {
                            unlinkat(&stage_fd, leaf, AtFlags::empty()).map_err(|e| {
                                StoreError::Io(format!(
                                    "unlink duplicate staged hard link `{rel}`: {e}"
                                ))
                            })?;
                            drop(stage_fd);
                            let _ = unlinkat(&parent_fd, &stage_name, AtFlags::REMOVEDIR);
                            if rel.ends_with(".sqlite3") {
                                restored_sqlite = true;
                            }
                        } else {
                            return Err(StoreError::Conflict {
                                current: Some(format!(
                                    "cannot restore staged `{rel}` from `{stage_name}/{leaf}` (distinct file exists at target); both preserved for operator recovery"
                                )),
                            });
                        }
                    }
                    Err(e) => {
                        return Err(StoreError::Conflict {
                            current: Some(format!(
                                "cannot restore staged `{rel}` from `{stage_name}/{leaf}` ({e}); preserved for operator recovery"
                            )),
                        });
                    }
                }
            }
        }
        Ok(restored_sqlite)
    }
}

fn validate_relative_components(rel: &str) -> Result<Vec<&str>, StoreError> {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return Err(StoreError::Invalid(format!(
            "refusing invalid relative state path `{rel}`"
        )));
    }
    let parts: Vec<&str> = rel.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(StoreError::Invalid(format!(
            "refusing invalid relative state path `{rel}`"
        )));
    }
    Ok(parts)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt as _;

    #[test]
    fn safe_unlink_verified_in_dir_refuses_replaced_inode() {
        let dir = tempfile::tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        std::fs::create_dir_all(&shared).expect("mkdir shared");
        let db = shared.join("nonces.sqlite3");
        std::fs::write(&db, b"original").expect("write original");
        let orig_meta = std::fs::symlink_metadata(&db).expect("stat original");
        let orig_inode = (i128::from(orig_meta.dev()), i128::from(orig_meta.ino()));

        let replacement = shared.join("nonces.sqlite3.new");
        std::fs::write(&replacement, b"replacement").expect("write replacement");
        std::fs::rename(&replacement, &db).expect("replace db");
        let new_meta = std::fs::symlink_metadata(&db).expect("stat replacement");
        let new_inode = (i128::from(new_meta.dev()), i128::from(new_meta.ino()));
        assert_ne!(orig_inode, new_inode);

        let err =
            safe_unlink_verified_in_dir(dir.path(), "shared/nonces.sqlite3", Some(orig_inode))
                .expect_err("mismatched inode MUST refuse unlink");
        assert!(
            matches!(err, StoreError::Conflict { .. }),
            "expected Conflict, got {err:?}"
        );
        assert_eq!(
            std::fs::read(&db).expect("replacement must survive"),
            b"replacement"
        );

        safe_unlink_verified_in_dir(dir.path(), "shared/nonces.sqlite3", Some(new_inode))
            .expect("matching inode must unlink");
        assert!(!db.exists());
    }

    #[test]
    fn stage_and_unlink_verified_preserves_mismatched_candidate_after_staging() {
        use rustix::fs::{CWD, Mode, OFlags, openat};

        let dir = tempfile::tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        std::fs::create_dir_all(&shared).expect("mkdir shared");
        let db = shared.join("nonces.sqlite3");
        std::fs::write(&db, b"replacement-after-precheck").expect("write replacement");
        let actual_meta = std::fs::symlink_metadata(&db).expect("stat replacement");
        let actual_inode = (i128::from(actual_meta.dev()), i128::from(actual_meta.ino()));
        let wrong_inode = (actual_inode.0, actual_inode.1.wrapping_add(999_999));

        let parent_fd = openat(
            CWD,
            &shared,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .expect("open shared dir");

        let err = stage_and_unlink_verified(
            &parent_fd,
            "nonces.sqlite3",
            "shared/nonces.sqlite3",
            wrong_inode,
        )
        .expect_err("mismatched staged inode MUST fail with Conflict");
        assert!(
            matches!(err, StoreError::Conflict { .. }),
            "expected Conflict, got {err:?}"
        );
        assert_eq!(
            std::fs::read(&db).expect("replacement must be preserved"),
            b"replacement-after-precheck"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&shared)
            .expect("read shared")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, vec!["nonces.sqlite3".to_owned()]);

        stage_and_unlink_verified(
            &parent_fd,
            "nonces.sqlite3",
            "shared/nonces.sqlite3",
            actual_inode,
        )
        .expect("matching staged inode must unlink cleanly");
        assert!(!db.exists());
        assert_eq!(std::fs::read_dir(&shared).expect("read shared").count(), 0);
    }

    #[test]
    fn recover_staged_unlinks_handles_restore_hardlink_conflict_and_unverified() {
        let dir = tempfile::tempdir().expect("tempdir");
        let shared = dir.path().join("shared");
        let keys = dir.path().join("keys");
        std::fs::create_dir_all(&shared).expect("mkdir shared");
        std::fs::create_dir_all(&keys).expect("mkdir keys");

        let parents = vec!["shared".to_owned(), "keys".to_owned()];
        let verified: std::collections::BTreeSet<String> = [
            "shared/nonces.sqlite3".to_owned(),
            "keys/approval.key".to_owned(),
        ]
        .into_iter()
        .collect();

        // 1. Restore verified SQLite + verified key + sweep empty stage dir.
        let stage_db = shared.join(".umbel-unlink-1-aaaa");
        std::fs::create_dir(&stage_db).expect("mkdir stage_db");
        std::fs::write(stage_db.join("nonces.sqlite3"), b"staged-db").expect("write staged db");
        let stage_empty = shared.join(".umbel-unlink-1-bbbb");
        std::fs::create_dir(&stage_empty).expect("mkdir stage_empty");
        let stage_key = keys.join(".umbel-unlink-1-cccc");
        std::fs::create_dir(&stage_key).expect("mkdir stage_key");
        std::fs::write(stage_key.join("approval.key"), b"staged-key").expect("write staged key");

        let restored_sqlite =
            recover_staged_unlinks_in_dir(dir.path(), &parents, &verified).expect("recover staged");
        assert!(restored_sqlite, "restoring a .sqlite3 must return true");
        assert_eq!(
            std::fs::read(shared.join("nonces.sqlite3")).expect("restored db"),
            b"staged-db"
        );
        assert_eq!(
            std::fs::read(keys.join("approval.key")).expect("restored key"),
            b"staged-key"
        );
        assert!(!stage_db.exists() && !stage_empty.exists() && !stage_key.exists());

        // 2. Crash between `linkat` and unlinking staged copy (same-inode hard link): MUST
        //    succeed idempotently by removing the duplicate staged link and staging dir!
        let stage_hl = keys.join(".umbel-unlink-2-hl");
        std::fs::create_dir(&stage_hl).expect("mkdir stage_hl");
        std::fs::hard_link(keys.join("approval.key"), stage_hl.join("approval.key"))
            .expect("create same-inode hard link");
        let hl_res =
            recover_staged_unlinks_in_dir(dir.path(), &parents, &verified).expect("recover hl");
        assert!(!hl_res);
        assert!(
            !stage_hl.exists(),
            "duplicate hard-link stage must be pruned"
        );
        assert_eq!(
            std::fs::read(keys.join("approval.key")).expect("original key survives"),
            b"staged-key"
        );

        // 3. Distinct file occupying target path: MUST fail with Conflict and preserve BOTH!
        let stage_conflict = keys.join(".umbel-unlink-3-dddd");
        std::fs::create_dir(&stage_conflict).expect("mkdir stage_conflict");
        std::fs::write(stage_conflict.join("approval.key"), b"older-staged")
            .expect("write older staged");
        let err = recover_staged_unlinks_in_dir(dir.path(), &parents, &verified)
            .expect_err("occupied target with distinct inode MUST fail with Conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        assert_eq!(
            std::fs::read(keys.join("approval.key")).expect("occupied target intact"),
            b"staged-key"
        );
        assert_eq!(
            std::fs::read(stage_conflict.join("approval.key")).expect("staged copy preserved"),
            b"older-staged"
        );
        std::fs::remove_dir_all(&stage_conflict).expect("cleanup stage_conflict");

        // 4. Staged filename NOT in `verified_files`: MUST refuse with Conflict and preserve!
        let stage_unverified = keys.join(".umbel-unlink-4-unv");
        std::fs::create_dir(&stage_unverified).expect("mkdir stage_unverified");
        std::fs::write(stage_unverified.join("stray.key"), b"unverified").expect("write stray");
        let err = recover_staged_unlinks_in_dir(dir.path(), &parents, &verified)
            .expect_err("unverified staged file MUST fail with Conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        assert!(stage_unverified.join("stray.key").is_file());
        std::fs::remove_dir_all(&stage_unverified).expect("cleanup stage_unverified");

        // 5. Non-regular staged entry (directory): MUST refuse with Conflict and preserve!
        let stage_dir_entry = keys.join(".umbel-unlink-5-dir");
        std::fs::create_dir_all(stage_dir_entry.join("approval.key")).expect("mkdir nested");
        let err = recover_staged_unlinks_in_dir(dir.path(), &parents, &verified)
            .expect_err("non-regular staged entry MUST fail with Conflict");
        assert!(matches!(err, StoreError::Conflict { .. }));
        assert!(stage_dir_entry.join("approval.key").is_dir());
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use std::os::windows::fs::OpenOptionsExt as _;
    use std::sync::{Arc, Barrier};
    use std::time::Duration;
    use umbel_store::StoreError;
    use umbel_store::state::NonceStore as _;
    use umbel_store_embedded::state::{SqliteNonces, SqliteWriteFreeze};

    use super::{capture_windows_sqlite_snapshot, safe_unlink_verified_windows_sqlite_file};

    #[test]
    fn windows_sqlite_verified_delete_rejects_waiting_writer_and_active_handle() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state_dir = dir.path().join("state");
        std::fs::create_dir_all(state_dir.join("shared")).expect("mkdir shared");
        let db_path = state_dir.join("shared/nonces.sqlite3");

        {
            let store = SqliteNonces::new(&db_path, 5_000);
            assert!(store.consume("n1", 60_000, 1_000).expect("seed n1"));
        }

        // 1. Freeze -> prepare clean close -> capture snapshot -> independent waiting SQLite writer
        //    commits in-place after freeze drops (preserving NTFS file_id!). Verified delete MUST
        //    fail with Conflict and preserve the committed row.
        let freeze =
            SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
                .expect("freeze nonces")
                .expect("nonces exists");
        freeze
            .prepare_clean_close_for_verified_delete()
            .expect("prepare clean close");
        let snap = capture_windows_sqlite_snapshot(
            &state_dir,
            "shared/nonces.sqlite3",
            freeze.verified_inode(),
        )
        .expect("capture frozen snapshot");

        let started = Arc::new(Barrier::new(2));
        let started_bg = Arc::clone(&started);
        let db_bg = db_path.clone();
        let writer = std::thread::spawn(move || {
            let w = SqliteNonces::new(&db_bg, 5_000);
            started_bg.wait();
            w.consume("n2-waiting-writer", 60_000, 1_000)
                .expect("waiting writer commits after freeze drops")
        });
        started.wait();
        std::thread::sleep(Duration::from_millis(50));
        drop(freeze);
        assert!(writer.join().expect("join waiting writer"));

        let err = safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)
            .expect_err("waiting writer commit MUST block deletion with Conflict");
        assert!(
            matches!(err, StoreError::Conflict { .. }),
            "expected Conflict on post-freeze in-place commit, got {err:?}"
        );
        assert!(db_path.is_file(), "modified DB MUST be preserved");
        {
            let check_store = SqliteNonces::new(&db_path, 5_000);
            assert!(
                !check_store
                    .consume("n2-waiting-writer", 60_000, 1_000)
                    .expect("check n2"),
                "waiting writer's committed nonce MUST remain intact"
            );
        }

        // 2. Active concurrent write handle -> MUST fail with Conflict and preserve DB.
        let freeze2 =
            SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
                .expect("freeze2")
                .expect("nonces exists");
        freeze2
            .prepare_clean_close_for_verified_delete()
            .expect("prepare clean close 2");
        let snap2 = capture_windows_sqlite_snapshot(
            &state_dir,
            "shared/nonces.sqlite3",
            freeze2.verified_inode(),
        )
        .expect("capture snap2");
        drop(freeze2);

        let held_writer = std::fs::OpenOptions::new()
            .write(true)
            .share_mode(0x0000_0001 | 0x0000_0002)
            .open(&db_path)
            .expect("open competing write handle");
        let err_busy = safe_unlink_verified_windows_sqlite_file(&state_dir, &snap2)
            .expect_err("active write handle MUST block deletion");
        assert!(
            matches!(err_busy, StoreError::Conflict { .. }),
            "expected Conflict on active write handle, got {err_busy:?}"
        );
        assert!(db_path.is_file());
        drop(held_writer);

        // 3. Clean unmodified DB with no competing writer -> MUST delete cleanly!
        safe_unlink_verified_windows_sqlite_file(&state_dir, &snap2)
            .expect("unmodified DB deletes cleanly");
        assert!(!db_path.exists());
    }

    #[test]
    fn windows_sqlite_snapshot_and_delete_crosses_1gib_lock_byte_page() {
        use std::io::{Read as _, Seek as _, Write as _};
        use umbel_store::state::NonceStore as _;
        use umbel_store_embedded::state::{SqliteNonces, SqliteWriteFreeze};

        use super::{
            SQLITE_WIN_LOCK_BYTE_END, SQLITE_WIN_LOCK_BYTE_START, capture_windows_sqlite_snapshot,
            safe_unlink_verified_windows_sqlite_file,
        };

        let dir = tempfile::tempdir().expect("tempdir");
        let state_dir = dir.path().join("state");
        std::fs::create_dir_all(state_dir.join("shared")).expect("mkdir shared");
        let db_path = state_dir.join("shared/nonces.sqlite3");
        {
            let store = SqliteNonces::new(&db_path, 5_000);
            assert!(store.consume("big-n1", 60_000, 1_000).expect("seed big-n1"));
        }
        // Extend the SQLite file past the 1 GiB lock-byte range (`0x4000_0000..0x4000_0200`) and
        // write a sentinel after the lock-byte region so both sides of the boundary are hashed.
        {
            let mut f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&db_path)
                .expect("open db to extend");
            f.set_len(SQLITE_WIN_LOCK_BYTE_END + 4096)
                .expect("extend db past 1 GiB");
            f.seek(std::io::SeekFrom::Start(SQLITE_WIN_LOCK_BYTE_END + 16))
                .expect("seek past lock byte");
            f.write_all(b"post-lock-byte-sentinel")
                .expect("write sentinel");
            f.sync_all().expect("sync extended db");
        }

        let freeze =
            SqliteWriteFreeze::lock_under_state_dir(&state_dir, "shared", "nonces.sqlite3", 5_000)
                .expect("freeze >1GiB nonces")
                .expect("nonces exists");
        freeze
            .prepare_clean_close_for_verified_delete()
            .expect("prepare clean close on >1GiB db");

        // Prove SQLite's Windows VFS genuinely holds a mandatory LockFileEx lock at 0x4000_0000
        // that denies a naive second-handle read (ERROR_LOCK_VIOLATION = 33).
        {
            let mut probe = std::fs::File::open(&db_path).expect("open probe handle");
            probe
                .seek(std::io::SeekFrom::Start(SQLITE_WIN_LOCK_BYTE_START))
                .expect("seek to lock byte");
            let mut byte = [0u8; 1];
            let lock_err = probe
                .read(&mut byte)
                .expect_err("direct read at 0x4000_0000 MUST fail with ERROR_LOCK_VIOLATION");
            assert_eq!(
                lock_err.raw_os_error(),
                Some(33),
                "expected ERROR_LOCK_VIOLATION (33), got {lock_err:?}"
            );
        }

        let snap = capture_windows_sqlite_snapshot(
            &state_dir,
            "shared/nonces.sqlite3",
            freeze.verified_inode(),
        )
        .expect("capture_windows_sqlite_snapshot MUST succeed across 1 GiB lock-byte page");
        drop(freeze);

        safe_unlink_verified_windows_sqlite_file(&state_dir, &snap)
            .expect("safe_unlink_verified_windows_sqlite_file MUST delete >1GiB DB cleanly");
        assert!(!db_path.exists());
    }
}

#[cfg(test)]
mod common_tests {
    use std::io::{Seek as _, Write as _};

    use super::{
        SQLITE_WIN_LOCK_BYTE_END, SQLITE_WIN_LOCK_BYTE_START, sha256_file_handle_skipping_range,
    };

    #[test]
    fn sha256_skipping_range_ignores_lock_bytes_and_catches_edits_on_either_side() {
        assert_eq!(SQLITE_WIN_LOCK_BYTE_START, 0x4000_0000);
        assert_eq!(SQLITE_WIN_LOCK_BYTE_END - SQLITE_WIN_LOCK_BYTE_START, 512);

        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path().join("sample.db");
        let mut data = vec![0x41u8; 4096];
        std::fs::write(&p, &data).expect("write sample");

        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&p)
            .expect("open sample");
        let h0 = sha256_file_handle_skipping_range(&mut f, "sample.db", 1024, 1536).expect("h0");

        // Mutating inside [1024, 1536) MUST NOT change the digest.
        f.seek(std::io::SeekFrom::Start(1200)).expect("seek mid");
        f.write_all(&[0xFF; 32])
            .expect("write inside skipped range");
        let h_inside =
            sha256_file_handle_skipping_range(&mut f, "sample.db", 1024, 1536).expect("h_inside");
        assert_eq!(h0, h_inside);

        // Mutating 1 byte BEFORE skip_start MUST change the digest.
        f.seek(std::io::SeekFrom::Start(24)).expect("seek header");
        f.write_all(&[0x01]).expect("write before range");
        let h_before =
            sha256_file_handle_skipping_range(&mut f, "sample.db", 1024, 1536).expect("h_before");
        assert_ne!(h0, h_before);

        // Restore byte 24, mutate 1 byte AFTER skip_end -> MUST change the digest.
        data[24] = 0x41;
        data[2000] = 0x99;
        std::fs::write(&p, &data).expect("write after range");
        let mut f2 = std::fs::File::open(&p).expect("reopen");
        let h_after =
            sha256_file_handle_skipping_range(&mut f2, "sample.db", 1024, 1536).expect("h_after");
        assert_ne!(h0, h_after);
    }
}

//! Durable state-move marker I/O, host-key preflight validation, and `store-move-abort --state`
//! recovery (phase 6 specification, section 6.4).

use std::collections::BTreeMap;
#[cfg(not(unix))]
use std::fs::OpenOptions;
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use umbel_store::StoreError;
use umbel_store::state::StateError;
use umbel_store_embedded::state::{
    STATE_CUTOVER_MARKER_REL, STATE_MOVE_LOCK_REL, STATE_MOVE_MARKER_REL, try_lock_no_single_serve,
};
use umbel_store_postgres::{
    KEY_BYTES, MAX_EXTENDED_LONG_LIVED_BYTES, NAMING_KEY, PgAdminConnection, PgStateContext,
    STATE_SPACE_NAME, SchemaName, encode_hex, fill_random, space_schema_exists,
};
use zeroize::Zeroizing;

use crate::backends::postgres::{
    admin_connect_config, check_separation_preserving_source, connect_backend_runtime,
    find_backend, map_keyring_unavailable, open_keyring,
};
use crate::backends::state::HOST_KEY_NAMES;
use crate::workspace::{KeyringConfig, Layout, Workspace, read_key};

/// Strict phase enum for `state/state-move.json` so any unrecognized or corrupted phase string
/// fails deserialization closed as `StoreError::Corrupt` rather than re-entering target writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum MovePhase {
    Copy,
    Cleanup,
}

impl MovePhase {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Copy => "copy",
            Self::Cleanup => "cleanup",
        }
    }
}

/// Durable local state-move reservation file (`state/state-move.json`) paired with `<state>`'s
/// `move:<moveId>` reservation row and durable `move-receipt:<moveId>` verification receipt so
/// interrupted moves can resume safely across copy, verification, and local cleanup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StateMoveMarker {
    pub(super) move_id: String,
    pub(super) target: String,
    pub(super) schema: String,
    #[serde(default)]
    pub(super) target_system_id: String,
    #[serde(default)]
    pub(super) target_database: String,
    #[serde(default)]
    pub(super) keyring_system_id: String,
    #[serde(default)]
    pub(super) keyring_database: String,
    pub(super) phase: MovePhase,
    #[serde(default)]
    pub(super) receipt_digest: Option<String>,
    #[serde(default)]
    pub(super) verified_non_key_files: Vec<String>,
    #[serde(default)]
    pub(super) verified_key_files: Vec<String>,
    #[serde(default)]
    pub(super) verified_file_digests: BTreeMap<String, String>,
    /// Receipt-authenticated OS file identities and content/metadata proofs
    /// (`[dev_or_vol, ino_or_idx, proof]`) of auxiliary removable files (`events.vis.sqlite3`,
    /// `projection.lock`) and SQLite `-wal`/`-shm`/`-journal` sidecars captured before receipt
    /// commit, so cleanup recovery after a crash verifies both OS identity and content/metadata
    /// (defeating Unix inode reuse) before unlinking any leftover original (B3).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) verified_cleanup_inodes: BTreeMap<String, [String; 3]>,
    pub(super) counts: Option<Value>,
    pub(super) digests: Option<Value>,
}

/// Durable completed-cutover fence (`state/state-moved.json`) persisted BEFORE releasing
/// `state/state-move.json` so `single`-mode startups and embedded writers fail closed after
/// cutover while `shared` deployments allow this regular file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StateCutoverMarker {
    pub(super) move_id: String,
    pub(super) target: String,
    pub(super) schema: String,
    pub(super) target_system_id: String,
    pub(super) target_database: String,
    pub(super) keyring_system_id: String,
    pub(super) keyring_database: String,
    #[serde(default)]
    pub(super) migrated_keys: BTreeMap<String, String>,
    pub(super) completed: bool,
}

/// Compute the canonical SHA-256 target receipt digest binding the move ID, verified target and
/// keyring database identities, schema, counts, per-store digests, verified removable file lists,
/// flat source file digests, and (when non-empty) verified cleanup OS identities (omitted when
/// empty for backward compatibility with legacy v3 receipts; B3 #4).
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_receipt_digest(
    move_id: &str,
    target: &str,
    target_system_id: &str,
    target_database: &str,
    keyring_system_id: &str,
    keyring_database: &str,
    schema: &str,
    counts: &Value,
    digests: &Value,
    verified_non_key_files: &[String],
    verified_key_files: &[String],
    verified_file_digests: &BTreeMap<String, String>,
    verified_cleanup_inodes: &BTreeMap<String, [String; 3]>,
) -> String {
    let mut payload = json!({
        "v": 3,
        "moveId": move_id,
        "target": target,
        "targetSystemId": target_system_id,
        "targetDatabase": target_database,
        "keyringSystemId": keyring_system_id,
        "keyringDatabase": keyring_database,
        "schema": schema,
        "counts": counts,
        "digests": digests,
        "verifiedNonKeyFiles": verified_non_key_files,
        "verifiedKeyFiles": verified_key_files,
        "verifiedFileDigests": verified_file_digests,
    });
    if !verified_cleanup_inodes.is_empty()
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert(
            "verifiedCleanupInodes".to_owned(),
            json!(verified_cleanup_inodes),
        );
    }
    digest_json(&payload)
}

/// Fail-closed check for `state/state-moved.json` via `symlink_metadata`: returns `Ok(true)` for
/// any existing path (including a dangling symlink), `Ok(false)` ONLY for `NotFound`, and
/// propagates any other I/O error.
pub(super) fn cutover_marker_present(state_dir: &Path) -> Result<bool, StoreError> {
    let path = state_dir.join(STATE_CUTOVER_MARKER_REL);
    match fs::symlink_metadata(&path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(StoreError::Io(format!("stat {}: {e}", path.display()))),
    }
}

pub(super) fn map_state(err: StateError) -> StoreError {
    match err {
        StateError::Invalid(msg) => StoreError::Invalid(msg),
        StateError::Conflict(msg) => StoreError::Conflict { current: Some(msg) },
        StateError::Timeout { .. } => StoreError::Busy,
        StateError::Unavailable { retryable, .. } => StoreError::Unavailable { retryable },
        StateError::Corrupt { message, .. }
        | StateError::MigrationRequired { message, .. }
        | StateError::UpgradeRequired { message, .. } => StoreError::Corrupt(message),
        StateError::Failed { message, .. } => StoreError::Io(message),
        other => StoreError::Io(other.to_string()),
    }
}

pub(super) fn sync_dir(dir: &Path) -> Result<(), StoreError> {
    #[cfg(unix)]
    {
        let handle = File::open(dir)
            .map_err(|e| StoreError::Io(format!("open {} for fsync: {e}", dir.display())))?;
        handle
            .sync_all()
            .map_err(|e| StoreError::Io(format!("fsync {}: {e}", dir.display())))?;
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
    Ok(())
}

/// Validate `state_dir` and `state_dir/locks` without following symlinks, creating them only if
/// absent, and on Unix return `(state_fd, locks_fd)` opened with `O_DIRECTORY | O_NOFOLLOW` so
/// locking, staging, atomic rename, and temp sweeping operate strictly relative to the validated
/// directory handles (never following a symlinked `state/` or `state/locks/`).
#[cfg(unix)]
fn open_state_and_locks_nofollow(
    state_dir: &Path,
) -> Result<(rustix::fd::OwnedFd, rustix::fd::OwnedFd), StoreError> {
    use rustix::fs::{CWD, Mode, OFlags, mkdirat, openat};
    use rustix::io::Errno;

    let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let state_fd = match openat(CWD, state_dir, dir_flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => {
            fs::create_dir_all(state_dir)
                .map_err(|e| StoreError::Io(format!("create {}: {e}", state_dir.display())))?;
            openat(CWD, state_dir, dir_flags, Mode::empty()).map_err(|err| match err {
                Errno::LOOP | Errno::NOTDIR => StoreError::Invalid(format!(
                    "refusing to use symlink or non-directory `{}`",
                    state_dir.display()
                )),
                other => StoreError::Io(format!("open {}: {other}", state_dir.display())),
            })?
        }
        Err(Errno::LOOP | Errno::NOTDIR) => {
            return Err(StoreError::Invalid(format!(
                "refusing to use symlink or non-directory `{}`",
                state_dir.display()
            )));
        }
        Err(err) => {
            return Err(StoreError::Io(format!(
                "open {}: {err}",
                state_dir.display()
            )));
        }
    };
    let locks_fd = match openat(&state_fd, "locks", dir_flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => {
            match mkdirat(&state_fd, "locks", Mode::from_bits_truncate(0o700)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(err) => {
                    return Err(StoreError::Io(format!(
                        "create {}/locks: {err}",
                        state_dir.display()
                    )));
                }
            }
            openat(&state_fd, "locks", dir_flags, Mode::empty()).map_err(|err| match err {
                Errno::LOOP | Errno::NOTDIR => StoreError::Invalid(format!(
                    "refusing to use symlink or non-directory `{}/locks`",
                    state_dir.display()
                )),
                other => StoreError::Io(format!("open {}/locks: {other}", state_dir.display())),
            })?
        }
        Err(Errno::LOOP | Errno::NOTDIR) => {
            return Err(StoreError::Invalid(format!(
                "refusing to use symlink or non-directory `{}/locks`",
                state_dir.display()
            )));
        }
        Err(err) => {
            return Err(StoreError::Io(format!(
                "open {}/locks: {err}",
                state_dir.display()
            )));
        }
    };
    Ok((state_fd, locks_fd))
}

#[cfg(not(unix))]
fn ensure_state_and_locks_real_dirs(state_dir: &Path) -> Result<std::path::PathBuf, StoreError> {
    let check_or_create = |dir: &Path| -> Result<(), StoreError> {
        match fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(StoreError::Invalid(format!(
                        "refusing to use symlink or non-directory `{}`",
                        dir.display()
                    )));
                }
                Ok(())
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => fs::create_dir_all(dir)
                .map_err(|err| StoreError::Io(format!("create {}: {err}", dir.display()))),
            Err(e) => Err(StoreError::Io(format!("stat {}: {e}", dir.display()))),
        }
    };
    check_or_create(state_dir)?;
    let locks = state_dir.join("locks");
    check_or_create(&locks)?;
    Ok(locks)
}

pub(super) fn validate_state_and_locks_dir(state_dir: &Path) -> Result<(), StoreError> {
    #[cfg(unix)]
    {
        let _ = open_state_and_locks_nofollow(state_dir)?;
    }
    #[cfg(not(unix))]
    {
        let _ = ensure_state_and_locks_real_dirs(state_dir)?;
    }
    Ok(())
}

/// Open or create a lock file inside `dir_fd` strictly without following symlinks (and verify
/// it is a regular file).
#[cfg(unix)]
fn open_lock_file_nofollow_unix(
    dir_fd: &rustix::fd::OwnedFd,
    name: &str,
    display_path: &str,
) -> Result<File, StoreError> {
    use rustix::fs::{FileType, Mode, OFlags, fstat, openat};
    use rustix::io::Errno;

    let mut retries = 0u8;
    let fd = loop {
        match openat(
            dir_fd,
            name,
            OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        ) {
            Ok(fd) => break fd,
            Err(Errno::EXIST) => match openat(
                dir_fd,
                name,
                OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(fd) => break fd,
                Err(Errno::NOENT) if retries < 8 => {
                    retries += 1;
                    continue;
                }
                Err(Errno::LOOP) => {
                    return Err(StoreError::Invalid(format!(
                        "refusing to lock symlink `{display_path}`"
                    )));
                }
                Err(other) => {
                    return Err(StoreError::Io(format!("open {display_path}: {other}")));
                }
            },
            Err(Errno::NOENT) if retries < 8 => {
                retries += 1;
                continue;
            }
            Err(Errno::LOOP) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to lock symlink `{display_path}`"
                )));
            }
            Err(other) => {
                return Err(StoreError::Io(format!("open {display_path}: {other}")));
            }
        }
    };
    let st = fstat(&fd).map_err(|e| StoreError::Io(format!("fstat {display_path}: {e}")))?;
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
        return Err(StoreError::Invalid(format!(
            "refusing to lock non-file `{display_path}`"
        )));
    }
    Ok(File::from(fd))
}

#[cfg(not(unix))]
fn open_lock_file_non_unix(lock_path: &Path) -> Result<File, StoreError> {
    let check_not_symlink = || -> Result<(), StoreError> {
        if let Ok(meta) = fs::symlink_metadata(lock_path) {
            if meta.file_type().is_symlink() {
                return Err(StoreError::Invalid(format!(
                    "refusing to lock symlink `{}`",
                    lock_path.display()
                )));
            }
            if !meta.is_file() {
                return Err(StoreError::Invalid(format!(
                    "refusing to lock non-file `{}`",
                    lock_path.display()
                )));
            }
        }
        Ok(())
    };
    let mut retries = 0u8;
    loop {
        check_not_symlink()?;
        let mut create_opts = OpenOptions::new();
        create_opts.read(true).write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt as _;
            // FILE_FLAG_OPEN_REPARSE_POINT: never follow symlinks/junctions at open time.
            create_opts.custom_flags(0x0020_0000);
        }
        match create_opts.open(lock_path) {
            Ok(file) => return Ok(file),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                check_not_symlink()?;
                let mut open_opts = OpenOptions::new();
                open_opts.read(true).write(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt as _;
                    open_opts.custom_flags(0x0020_0000);
                }
                match open_opts.open(lock_path) {
                    Ok(file) => {
                        let meta = file.metadata().map_err(|e| {
                            StoreError::Io(format!("metadata {}: {e}", lock_path.display()))
                        })?;
                        #[cfg(windows)]
                        {
                            use std::os::windows::fs::MetadataExt as _;
                            if (meta.file_attributes() & 0x0400) != 0 {
                                return Err(StoreError::Invalid(format!(
                                    "refusing to lock symlink/reparse point `{}`",
                                    lock_path.display()
                                )));
                            }
                        }
                        if !meta.is_file() {
                            return Err(StoreError::Invalid(format!(
                                "refusing to lock non-file `{}`",
                                lock_path.display()
                            )));
                        }
                        return Ok(file);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound && retries < 8 => {
                        retries += 1;
                        continue;
                    }
                    Err(e) => {
                        return Err(StoreError::Io(format!("open {}: {e}", lock_path.display())));
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound && retries < 8 => {
                retries += 1;
                continue;
            }
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "open {}: {err}",
                    lock_path.display()
                )));
            }
        }
    }
}

#[cfg(windows)]
fn pin_dir_windows(dir: &Path) -> Result<File, StoreError> {
    use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
    // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT without FILE_SHARE_DELETE
    // pins this parent directory against rename/replace/delete during lock-file open.
    let handle = OpenOptions::new()
        .read(true)
        .custom_flags(0x0200_0000 | 0x0020_0000)
        .share_mode(0x0000_0001 | 0x0000_0002)
        .open(dir)
        .map_err(|e| StoreError::Io(format!("pin {}: {e}", dir.display())))?;
    let meta = handle
        .metadata()
        .map_err(|e| StoreError::Io(format!("metadata {}: {e}", dir.display())))?;
    if (meta.file_attributes() & 0x0400) != 0 || !meta.is_dir() {
        return Err(StoreError::Invalid(format!(
            "refusing symlink/non-directory `{}`",
            dir.display()
        )));
    }
    Ok(handle)
}

/// OS advisory file-lock guard that unlocks before closing its file descriptor (#4635).
pub(super) struct StateLockGuard {
    file: File,
}

impl Drop for StateLockGuard {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs (#4635), and so Windows releases the lock immediately.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Acquire the workspace lock (`state/lock`) without following symlinks on `state/` or
/// `state/lock` (so a dangling symlink at `state/lock` can never create or lock a target
/// outside the workspace during `store-move --state` or `store-move-abort --state`).
pub(super) fn acquire_workspace_lock_nofollow(
    state_dir: &Path,
    timeout_ms: u64,
) -> Result<StateLockGuard, StoreError> {
    #[cfg(unix)]
    let file = {
        let (state_fd, _locks_fd) = open_state_and_locks_nofollow(state_dir)?;
        let display = format!("{}/lock", state_dir.display());
        open_lock_file_nofollow_unix(&state_fd, "lock", &display)?
    };
    #[cfg(not(unix))]
    let file = {
        let _ = ensure_state_and_locks_real_dirs(state_dir)?;
        #[cfg(windows)]
        let _state_pin = pin_dir_windows(state_dir)?;
        open_lock_file_non_unix(&state_dir.join("lock"))?
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.max(1));
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(StateLockGuard { file }),
            Err(fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(fs::TryLockError::WouldBlock) => return Err(StoreError::Busy),
            Err(fs::TryLockError::Error(e)) => {
                return Err(StoreError::Io(format!(
                    "lock {}/lock: {e}",
                    state_dir.display()
                )));
            }
        }
    }
}

pub(super) fn acquire_state_move_lock(state_dir: &Path) -> Result<StateLockGuard, StoreError> {
    #[cfg(unix)]
    let file = {
        let (_state_fd, locks_fd) = open_state_and_locks_nofollow(state_dir)?;
        let lock_name = STATE_MOVE_LOCK_REL
            .strip_prefix("locks/")
            .unwrap_or(STATE_MOVE_LOCK_REL);
        let display = format!("{}/{STATE_MOVE_LOCK_REL}", state_dir.display());
        open_lock_file_nofollow_unix(&locks_fd, lock_name, &display)?
    };
    #[cfg(not(unix))]
    let file = {
        let _ = ensure_state_and_locks_real_dirs(state_dir)?;
        #[cfg(windows)]
        let (_state_pin, _locks_pin) = (
            pin_dir_windows(state_dir)?,
            pin_dir_windows(&state_dir.join("locks"))?,
        );
        open_lock_file_non_unix(&state_dir.join(STATE_MOVE_LOCK_REL))?
    };
    file.try_lock().map_err(|_| StoreError::Busy)?;
    Ok(StateLockGuard { file })
}

pub(super) fn read_move_marker(state_dir: &Path) -> Result<Option<StateMoveMarker>, StoreError> {
    read_state_json_nofollow::<StateMoveMarker>(
        state_dir,
        STATE_MOVE_MARKER_REL,
        "state-move marker",
    )
}

/// Check whether `state/state-moved.json` already exists AND matches every field of `marker` plus
/// `expected_keys` (`completed == true`). Returns `Ok(false)` ONLY when `state/state-moved.json`
/// is absent; fails closed with `StoreError::Corrupt` / `Conflict` if present with mismatched or
/// corrupt contents (Astra B3).
pub(super) fn has_matching_cutover_marker(
    state_dir: &Path,
    marker: &StateMoveMarker,
    expected_keys: &BTreeMap<String, String>,
) -> Result<bool, StoreError> {
    let Some(cutover) = read_state_json_nofollow::<StateCutoverMarker>(
        state_dir,
        STATE_CUTOVER_MARKER_REL,
        "state-moved cutover marker",
    )?
    else {
        return Ok(false);
    };
    if !cutover.completed
        || cutover.move_id != marker.move_id
        || cutover.target != marker.target
        || cutover.schema != marker.schema
        || cutover.target_system_id != marker.target_system_id
        || cutover.target_database != marker.target_database
        || cutover.keyring_system_id != marker.keyring_system_id
        || cutover.keyring_database != marker.keyring_database
        || cutover.migrated_keys != *expected_keys
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state/state-moved.json does not match active state-move marker `{}`; refusing cleanup",
                marker.move_id
            )),
        });
    }
    Ok(true)
}

fn read_state_json_nofollow<T: serde::de::DeserializeOwned>(
    state_dir: &Path,
    rel: &str,
    label: &str,
) -> Result<Option<T>, StoreError> {
    let path = state_dir.join(rel);
    #[cfg(unix)]
    let raw = {
        use rustix::fs::{CWD, Mode, OFlags, openat};
        use rustix::io::Errno;
        use std::io::Read as _;

        // Open ONLY `state_dir` read-only with `O_NOFOLLOW`, never creating `state/` or
        // `state/locks/`, so preflight checks on refused aborts touch nothing on disk.
        let state_fd = match openat(
            CWD,
            state_dir,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to use symlink or non-directory `{}`",
                    state_dir.display()
                )));
            }
            Err(err) => {
                return Err(StoreError::Io(format!(
                    "open {}: {err}",
                    state_dir.display()
                )));
            }
        };
        let fd = match openat(
            &state_fd,
            rel,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(Errno::LOOP) => {
                return Err(StoreError::Invalid(format!(
                    "refusing to read symlink `{}`",
                    path.display()
                )));
            }
            Err(err) => {
                return Err(StoreError::Io(format!("open {}: {err}", path.display())));
            }
        };
        let mut f = File::from(fd);
        let meta = f
            .metadata()
            .map_err(|e| StoreError::Io(format!("stat {}: {e}", path.display())))?;
        if !meta.is_file() {
            return Err(StoreError::Invalid(format!(
                "refusing to read non-regular file `{}`",
                path.display()
            )));
        }
        let mut s = String::new();
        f.read_to_string(&mut s)
            .map_err(|e| StoreError::Io(format!("read {}: {e}", path.display())))?;
        s
    };
    #[cfg(not(unix))]
    let raw = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(StoreError::Invalid(format!(
                "refusing to read symlink `{}`",
                path.display()
            )));
        }
        Ok(_) => fs::read_to_string(&path)
            .map_err(|e| StoreError::Io(format!("read {}: {e}", path.display())))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(StoreError::Io(format!("stat {}: {e}", path.display()))),
    };
    serde_json::from_str::<T>(&raw)
        .map(Some)
        .map_err(|e| StoreError::Corrupt(format!("malformed {label} {}: {e}", path.display())))
}

fn write_atomic_json<T: Serialize>(
    state_dir: &Path,
    rel: &str,
    tmp_prefix: &str,
    value: &T,
) -> Result<(), StoreError> {
    let mut nonce = [0u8; 8];
    fill_random(&mut nonce)?;
    let tmp_name = format!(
        ".{tmp_prefix}.{}.{}.tmp",
        std::process::id(),
        encode_hex(&nonce)
    );
    let body = serde_json::to_vec_pretty(value)
        .map_err(|e| StoreError::Io(format!("serialize {rel}: {e}")))?;

    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, Mode, OFlags, fsync, openat, renameat, unlinkat};

        let (state_fd, locks_fd) = open_state_and_locks_nofollow(state_dir)?;
        let fd = openat(
            &locks_fd,
            &tmp_name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(|e| StoreError::Io(format!("create locks/{tmp_name}: {e}")))?;
        let mut f = File::from(fd);
        f.write_all(&body)
            .and_then(|()| f.sync_all())
            .map_err(|e| {
                let _ = unlinkat(&locks_fd, &tmp_name, AtFlags::empty());
                StoreError::Io(format!("write locks/{tmp_name}: {e}"))
            })?;
        drop(f);
        renameat(&locks_fd, &tmp_name, &state_fd, rel).map_err(|e| {
            let _ = unlinkat(&locks_fd, &tmp_name, AtFlags::empty());
            StoreError::Io(format!("rename {rel}: {e}"))
        })?;
        fsync(&locks_fd).map_err(|e| StoreError::Io(format!("fsync state/locks: {e}")))?;
        fsync(&state_fd).map_err(|e| StoreError::Io(format!("fsync state: {e}")))?;
        // Sync the workspace root directory too so a freshly created `state/` directory entry is
        // durable across power loss before PostgreSQL acquires a non-expiring move reservation
        // (Astra B3).
        if let Some(root_dir) = state_dir.parent()
            && !root_dir.as_os_str().is_empty()
        {
            sync_dir(root_dir)?;
        }
    }
    #[cfg(not(unix))]
    {
        let staging_dir = ensure_state_and_locks_real_dirs(state_dir)?;
        let path = state_dir.join(rel);
        let tmp = staging_dir.join(&tmp_name);
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| StoreError::Io(format!("create {}: {e}", tmp.display())))?;
        f.write_all(&body)
            .and_then(|()| f.sync_all())
            .map_err(|e| {
                let _ = fs::remove_file(&tmp);
                StoreError::Io(format!("write {}: {e}", tmp.display()))
            })?;
        drop(f);
        #[cfg(windows)]
        umbel_windows::delete::replace_file_write_through(&tmp, &path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            StoreError::Io(format!("durable rename {}: {e}", path.display()))
        })?;
        #[cfg(all(not(unix), not(windows)))]
        {
            fs::rename(&tmp, &path).map_err(|e| {
                let _ = fs::remove_file(&tmp);
                StoreError::Io(format!("rename {}: {e}", path.display()))
            })?;
            sync_dir(&staging_dir)?;
            sync_dir(state_dir)?;
        }
    }
    Ok(())
}

/// Remove any leftover staged marker temp files inside `state/locks/` from an interrupted rename,
/// strictly relative to a validated `O_NOFOLLOW | O_DIRECTORY` handle so a symlinked `state/locks`
/// can never cause unlinks outside the workspace.
pub(super) fn sweep_staged_marker_temps(state_dir: &Path) -> Result<(), StoreError> {
    #[cfg(unix)]
    {
        use rustix::fs::{AtFlags, Dir, FileType, statat, unlinkat};

        let (_state_fd, locks_fd) = open_state_and_locks_nofollow(state_dir)?;
        let dir = Dir::read_from(&locks_fd)
            .map_err(|e| StoreError::Io(format!("read {}/locks: {e}", state_dir.display())))?;
        let mut to_remove = Vec::new();
        for entry in dir {
            let Ok(entry) = entry else {
                continue;
            };
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if (name.starts_with(".state-move.") || name.starts_with(".state-moved."))
                && name.ends_with(".tmp")
            {
                to_remove.push(name.to_owned());
            }
        }
        for name in to_remove {
            if let Ok(st) = statat(&locks_fd, &name, AtFlags::SYMLINK_NOFOLLOW)
                && FileType::from_raw_mode(st.st_mode) == FileType::RegularFile
            {
                let _ = unlinkat(&locks_fd, &name, AtFlags::empty());
            }
        }
    }
    #[cfg(not(unix))]
    {
        let staging_dir = ensure_state_and_locks_real_dirs(state_dir)?;
        let Ok(entries) = fs::read_dir(&staging_dir) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if (name.starts_with(".state-move.") || name.starts_with(".state-moved."))
                && name.ends_with(".tmp")
                && entry.file_type().is_ok_and(|ft| ft.is_file())
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

pub(super) fn write_move_marker(
    state_dir: &Path,
    marker: &StateMoveMarker,
) -> Result<(), StoreError> {
    write_atomic_json(state_dir, STATE_MOVE_MARKER_REL, "state-move", marker)
}

pub(super) fn write_cutover_marker(
    state_dir: &Path,
    marker: &StateCutoverMarker,
) -> Result<(), StoreError> {
    write_atomic_json(state_dir, STATE_CUTOVER_MARKER_REL, "state-moved", marker)
}

pub(super) fn remove_file_if_exists(path: &Path) -> Result<(), StoreError> {
    match fs::symlink_metadata(path) {
        Ok(_) => fs::remove_file(path)
            .map_err(|e| StoreError::Io(format!("remove {}: {e}", path.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(StoreError::Io(format!("stat {}: {e}", path.display()))),
    }
}

/// Validate every existing local host key in `state/keys/` BEFORE creating `state/state-move.json`
/// or reserving `@state`, ensuring oversized or malformed keys fail cleanly without stranding a
/// reservation (section 6.4).
pub(super) fn preflight_local_keys(layout: &Layout) -> Result<(), StoreError> {
    for name in HOST_KEY_NAMES {
        let path = layout.keys_dir().join(format!("{name}.key"));
        if !path.exists() {
            continue;
        }
        let raw = Zeroizing::new(
            read_key(&path).map_err(|err| StoreError::Corrupt(err.message().to_owned()))?,
        );
        if raw.len() < KEY_BYTES || raw.len() > MAX_EXTENDED_LONG_LIVED_BYTES {
            return Err(StoreError::Invalid(format!(
                "local host key `{name}` length {} bytes is outside supported range {}..={} bytes; rotate or shorten the key before running `store-move --state`",
                raw.len(),
                KEY_BYTES,
                MAX_EXTENDED_LONG_LIVED_BYTES
            )));
        }
    }
    Ok(())
}

/// Ensure an existing `state/state-move.json` and its parent directories (`state/locks/`,
/// `state/`, and workspace root) are durably fsynced before resuming into a non-expiring
/// PostgreSQL reservation, closing the window where an earlier run exited after renaming
/// `state/state-move.json` and before directory fsyncs completed (Astra B4).
pub(super) fn sync_move_marker_dirs(state_dir: &Path) -> Result<(), StoreError> {
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags, fsync, openat};
        let (state_fd, locks_fd) = open_state_and_locks_nofollow(state_dir)?;
        let marker_fd = openat(
            &state_fd,
            STATE_MOVE_MARKER_REL,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| StoreError::Io(format!("open {STATE_MOVE_MARKER_REL} for fsync: {e}")))?;
        fsync(&marker_fd)
            .map_err(|e| StoreError::Io(format!("fsync {STATE_MOVE_MARKER_REL}: {e}")))?;
        fsync(&locks_fd).map_err(|e| StoreError::Io(format!("fsync state/locks: {e}")))?;
        fsync(&state_fd).map_err(|e| StoreError::Io(format!("fsync state: {e}")))?;
        if let Some(root_dir) = state_dir.parent()
            && !root_dir.as_os_str().is_empty()
        {
            sync_dir(root_dir)?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = state_dir;
    }
    Ok(())
}

/// Verified preflight handle for an eligible pre-receipt `copy`-phase `store-move-abort --state`.
///
/// Binds both the write-ahead intent guard and the subsequent abort handler to the exact same
/// `move_id`, and carries a callback that acquires the destination PostgreSQL move-operation lease
/// (`acquire_state_move_op_lease`) and re-verifies no `move-receipt:<move_id>` has committed,
/// keeping that lease held through `FileStorage::append_ahead`'s durable sync (Astra B3).
pub(crate) struct EligibleAbort {
    pub(crate) move_id: String,
    #[cfg_attr(not(feature = "cli"), allow(dead_code))]
    pub(crate) lock_and_verify_no_receipt:
        Arc<dyn Fn() -> Result<Box<dyn Send>, String> + Send + Sync>,
}

/// Inspect local markers and PostgreSQL `@state` before taking move locks: creates no workspace,
/// move, or serve locks, no marker, and no journal (PKCS#11 keyring authentication may create
/// node-local `state/locks/pkcs11-*.lock`). Returns `Ok(EligibleAbort)` only when
/// `state/state-move.json` is in `copy` phase, `state/state-moved.json` is absent,
/// identities/schema match, and PostgreSQL `@state` holds no `move-receipt:<move_id>`; otherwise
/// returns the exact refusal directly (Astra B1 & B2).
pub(crate) fn preflight_state_move_abort(
    workspace: &Workspace,
) -> Result<EligibleAbort, StoreError> {
    if workspace.is_shared_deployment() {
        return Err(StoreError::Invalid(
            "workspace uses deployment.instances = \"shared\"; `store-move-abort --state` only applies to an aborted single-mode migration"
                .to_owned(),
        ));
    }
    let config = workspace.config();
    let root = workspace.root();
    if !matches!(
        config.backends.keyring,
        Some(KeyringConfig::Postgres { .. })
    ) {
        return Err(StoreError::Invalid(
            "store-move-abort --state requires [keyring] kind = \"postgres\" (D149)".to_owned(),
        ));
    }
    let layout = workspace.layout();
    if umbel_store_embedded::state::state_cutover_fenced(&layout.state_dir()) {
        return Err(StoreError::Conflict {
            current: Some(
                "host state cutover has already completed (`state/state-moved.json` exists); cannot abort"
                    .to_owned(),
            ),
        });
    }
    let Some(marker) = read_move_marker(&layout.state_dir())? else {
        return Err(StoreError::Invalid(
            "no in-progress `store-move --state` reservation (`state/state-move.json`) found"
                .to_owned(),
        ));
    };
    if marker.phase != MovePhase::Copy {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state/state-move.json is in `{}` phase after verified cutover; cannot abort — re-run `umbel store move --state --to {}` to finish cleanup",
                marker.phase.as_str(),
                marker.target
            )),
        });
    }
    let backend = find_backend(config, &marker.target)?;
    let pool = connect_backend_runtime(config, root, backend)?;
    let (target_sys_id, target_db) = pool.probe_database_identity()?;
    if marker.target_system_id.is_empty()
        || marker.target_database.is_empty()
        || marker.target_system_id != target_sys_id
        || marker.target_database != target_db
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "target backend `{}` reports ({target_sys_id}, db `{target_db}`), which does not match state/state-move.json target ({}, db `{}`)",
                marker.target, marker.target_system_id, marker.target_database
            )),
        });
    }
    let opened_kr = open_keyring(config, root, false).map_err(map_keyring_unavailable)?;
    let Some(kr_pool) = &opened_kr.pg_pool else {
        return Err(StoreError::Invalid(
            "store-move-abort --state requires a PostgreSQL keyring".to_owned(),
        ));
    };
    let (kr_sys_id, kr_db) = kr_pool.probe_database_identity()?;
    if marker.keyring_system_id.is_empty()
        || marker.keyring_database.is_empty()
        || marker.keyring_system_id != kr_sys_id
        || marker.keyring_database != kr_db
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "configured keyring reports ({kr_sys_id}, db `{kr_db}`), which does not match state/state-move.json keyring ({}, db `{}`)",
                marker.keyring_system_id, marker.keyring_database
            )),
        });
    }
    check_separation_preserving_source(&pool, kr_pool)?;
    let naming_key = opened_kr
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    if state_schema.as_str() != marker.schema {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "derived @state schema `{}` does not match state/state-move.json schema `{}`",
                state_schema.as_str(),
                marker.schema
            )),
        });
    }
    if !space_schema_exists(&pool, &state_schema)? {
        return Err(StoreError::Invalid(format!(
            "{}: @state schema `{}` is not initialized on backend `{}`",
            crate::store::codes::STORE_SCHEMA_OUTDATED,
            state_schema.as_str(),
            marker.target
        )));
    }
    let ctx = PgStateContext::new(
        pool,
        Arc::clone(&opened_kr.keyring),
        backend.id.clone(),
        state_schema,
        backend.rotate_hours,
    );
    ctx.key_admin().verify_authoritative_state_database()?;
    let ownership = ctx
        .key_admin()
        .inspect_state_move_ownership(&marker.move_id)?;
    refuse_abort_after_cutover(&ownership, &marker)?;
    let move_id = marker.move_id;
    let check_move_id = move_id.clone();
    let lock_and_verify_no_receipt: Arc<dyn Fn() -> Result<Box<dyn Send>, String> + Send + Sync> =
        Arc::new(move || {
            umbel_store::blocking::in_blocking(|| {
                let key_admin = ctx.key_admin();
                let lease = key_admin
                    .acquire_state_move_op_lease()
                    .map_err(|err| format!("destination state-move lease busy: {err}"))?;
                key_admin
                    .verify_authoritative_state_database()
                    .map_err(|err| {
                        format!("target @state database authority check failed: {err}")
                    })?;
                let own = key_admin
                    .inspect_state_move_ownership(&check_move_id)
                    .map_err(|err| format!("failed to recheck move-receipt: {err}"))?;
                if own.receipt_exists_for_us {
                    return Err(format!(
                        "@state already holds verified move-receipt for `{check_move_id}`"
                    ));
                }
                if own.keyring_sealed_for_us {
                    return Err(format!(
                        "keyring reservation for `{check_move_id}` is already sealed for cutover; re-run `umbel store move --state` instead of aborting"
                    ));
                }
                Ok(Box::new(lease) as Box<dyn Send>)
            })
        });
    Ok(EligibleAbort {
        move_id,
        lock_and_verify_no_receipt,
    })
}

/// Refuse to abort a move whose receipt is committed or whose keyring reservation is sealed. The
/// preflight asks before the locks and the abort asks again under them.
fn refuse_abort_after_cutover(
    ownership: &umbel_store_postgres::StateMoveOwnership,
    marker: &StateMoveMarker,
) -> Result<(), StoreError> {
    if ownership.receipt_exists_for_us {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "@state already holds verified move-receipt for `{}`; cannot abort — re-run `umbel store move --state --to {}` to finish cleanup",
                marker.move_id, marker.target
            )),
        });
    }
    if ownership.keyring_sealed_for_us {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "keyring reservation for `{}` is already sealed for cutover; cannot abort — re-run `umbel store move --state --to {}` to complete cutover",
                marker.move_id, marker.target
            )),
        });
    }
    Ok(())
}

/// Abort an unverified `store-move --state` (`phase == "copy"`), clearing partial `@state` rows
/// and releasing the `@state` and keyring reservations (using keyring admin credentials if partial
/// `host:*` keys were already written) before removing `state/state-move.json` so `single`-mode
/// operation can resume cleanly.
///
/// Refuses to abort once verified cutover (`phase == "cleanup"`, `move-receipt:<id>`, or
/// `state/state-moved.json`) has been recorded. Always pins the locked abort to either the
/// caller-supplied `expected_move_id` or this call's preflighted `move_id` so concurrent marker
/// replacement can never roll back a different move (Astra B1).
pub(crate) fn abort_state_move_expected(
    workspace: &Workspace,
    expected_move_id: Option<&str>,
) -> Result<Value, StoreError> {
    abort_state_move_with_preflight_hook(workspace, expected_move_id, || {})
}

/// [`abort_state_move_expected`], calling `after_preflight` between the preflight and the locks so
/// a test can stand for another process changing the move there.
pub(super) fn abort_state_move_with_preflight_hook(
    workspace: &Workspace,
    expected_move_id: Option<&str>,
    after_preflight: impl FnOnce(),
) -> Result<Value, StoreError> {
    // Run preflight FIRST so any guaranteed refusal (post-cutover, absent marker, cleanup phase,
    // committed PostgreSQL move-receipt, identity/schema mismatch) returns without creating
    // `state/lock`, `state/locks/state-move.lock`, `single-serve.lock`, or sweeping staged temps.
    let preflight = preflight_state_move_abort(workspace)?;
    let pinned_move_id = expected_move_id.unwrap_or(preflight.move_id.as_str());
    if preflight.move_id != pinned_move_id {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state/state-move.json moveId `{}` changed from preflighted moveId `{pinned_move_id}`; retry `store-move-abort --state`",
                preflight.move_id
            )),
        });
    }
    after_preflight();

    let config = workspace.config();
    let root = workspace.root();
    let layout = workspace.layout();
    validate_state_and_locks_dir(&layout.state_dir())?;
    let _workspace_lock =
        acquire_workspace_lock_nofollow(&layout.state_dir(), config.journal.lock_timeout_ms)?;
    let _single_serve_lock = try_lock_no_single_serve(&layout.state_dir()).map_err(map_state)?;
    let _move_lock = acquire_state_move_lock(&layout.state_dir())?;
    sweep_staged_marker_temps(&layout.state_dir())?;

    if cutover_marker_present(&layout.state_dir())? {
        return Err(StoreError::Conflict {
            current: Some(
                "host state cutover has already completed (`state/state-moved.json` exists); cannot abort"
                    .to_owned(),
            ),
        });
    }

    let Some(marker) = read_move_marker(&layout.state_dir())? else {
        return Err(StoreError::Invalid(
            "no in-progress `store-move --state` reservation (`state/state-move.json`) found"
                .to_owned(),
        ));
    };

    if marker.move_id != pinned_move_id {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state/state-move.json moveId `{}` changed from `{pinned_move_id}` while acquiring locks; retry `store-move-abort --state`",
                marker.move_id
            )),
        });
    }

    if marker.phase != MovePhase::Copy {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "state/state-move.json is in `{}` phase after verified cutover; cannot abort — re-run `umbel store move --state --to {}` to finish cleanup",
                marker.phase.as_str(),
                marker.target
            )),
        });
    }

    let backend = find_backend(config, &marker.target)?;
    let pool = connect_backend_runtime(config, root, backend)?;
    let (target_sys_id, target_db) = pool.probe_database_identity()?;
    if marker.target_system_id.is_empty()
        || marker.target_database.is_empty()
        || marker.target_system_id != target_sys_id
        || marker.target_database != target_db
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "target backend `{}` reports ({target_sys_id}, db `{target_db}`), which does not match state/state-move.json target ({}, db `{}`)",
                marker.target, marker.target_system_id, marker.target_database
            )),
        });
    }

    let opened_kr = open_keyring(config, root, false).map_err(map_keyring_unavailable)?;
    let Some(kr_pool) = &opened_kr.pg_pool else {
        return Err(StoreError::Invalid(
            "store-move-abort --state requires a PostgreSQL keyring".to_owned(),
        ));
    };
    let (kr_sys_id, kr_db) = kr_pool.probe_database_identity()?;
    if marker.keyring_system_id.is_empty()
        || marker.keyring_database.is_empty()
        || marker.keyring_system_id != kr_sys_id
        || marker.keyring_database != kr_db
    {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "configured keyring reports ({kr_sys_id}, db `{kr_db}`), which does not match state/state-move.json keyring ({}, db `{}`)",
                marker.keyring_system_id, marker.keyring_database
            )),
        });
    }
    check_separation_preserving_source(&pool, kr_pool)?;
    let naming_key = opened_kr
        .keyring
        .load_long_lived_key(NAMING_KEY)
        .map_err(map_keyring_unavailable)?;
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    if state_schema.as_str() != marker.schema {
        return Err(StoreError::Conflict {
            current: Some(format!(
                "derived @state schema `{}` does not match state/state-move.json schema `{}`",
                state_schema.as_str(),
                marker.schema
            )),
        });
    }
    if !space_schema_exists(&pool, &state_schema)? {
        return Err(StoreError::Invalid(format!(
            "{}: @state schema `{}` is not initialized on backend `{}`",
            crate::store::codes::STORE_SCHEMA_OUTDATED,
            state_schema.as_str(),
            marker.target
        )));
    }

    let ctx = PgStateContext::new(
        pool,
        Arc::clone(&opened_kr.keyring),
        backend.id.clone(),
        state_schema,
        backend.rotate_hours,
    );
    let key_admin = ctx.key_admin();
    let ownership = key_admin.inspect_state_move_ownership(&marker.move_id)?;
    refuse_abort_after_cutover(&ownership, &marker)?;

    let keyring_admin = if ownership.keyring_reserved_by_us && ownership.keyring_has_host_keys {
        match config.backends.keyring.as_ref() {
            Some(KeyringConfig::Postgres { connection, .. }) => {
                let kr_admin_cfg = admin_connect_config(
                    root,
                    connection,
                    15_000,
                    config.store.lock_timeout_ms,
                    "keyring",
                )
                .map_err(|err| match err {
                    StoreError::Invalid(detail) => StoreError::Invalid(format!(
                        "partial host:* keys are already present in the PostgreSQL keyring ({detail}); configure `[keyring] admin_user` (with `admin_password_file` or `admin_password_env` if password auth is used), then re-run `store-move-abort --state` to remove them safely"
                    )),
                    other => other,
                })?;
                Some(Arc::new(
                    PgAdminConnection::connect(kr_admin_cfg).map_err(map_keyring_unavailable)?,
                ))
            }
            _ => None,
        }
    } else {
        None
    };

    let report = key_admin.abort_state_move_reservation(&marker.move_id, keyring_admin)?;

    let marker_path = layout.state_dir().join(STATE_MOVE_MARKER_REL);
    remove_file_if_exists(&marker_path)?;
    sync_dir(&layout.state_dir())?;

    Ok(json!({
        "aborted": true,
        "moveId": marker.move_id,
        "backend": marker.target,
        "schema": marker.schema,
        "clearedTarget": report.cleared_target,
        "clearedKeyring": report.cleared_keyring,
        "removedHostKeys": report.removed_host_keys,
    }))
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub(super) fn digest_json(value: &Value) -> String {
    format!(
        "sha256:{}",
        sha256_hex(umbel_store::canonical_json(value).as_bytes())
    )
}

/// Incremental canonical SHA-256 hasher for ordered streams (O(1) memory).
pub(super) struct StreamHasher {
    hasher: sha2::Sha256,
    count: usize,
}

impl StreamHasher {
    pub(super) fn new(tag: &str) -> Self {
        use sha2::Digest as _;
        let mut hasher = sha2::Sha256::new();
        hasher.update(tag.as_bytes());
        hasher.update([0u8]);
        Self { hasher, count: 0 }
    }

    pub(super) fn push_value(&mut self, value: &Value) {
        use sha2::Digest as _;
        let canon = umbel_store::canonical_json(value);
        let len = u64::try_from(canon.len()).unwrap_or(u64::MAX);
        self.hasher.update(len.to_be_bytes());
        self.hasher.update(canon.as_bytes());
        self.count += 1;
    }

    pub(super) fn finish(self) -> (usize, String) {
        use sha2::Digest as _;
        let digest = self.hasher.finalize();
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        (self.count, format!("sha256:{hex}"))
    }
}

pub(super) fn verify_equal(
    store: &str,
    src_count: usize,
    dst_count: usize,
    src_digest: &str,
    dst_digest: &str,
) -> Result<(), StoreError> {
    if src_count != dst_count || src_digest != dst_digest {
        return Err(StoreError::Corrupt(format!(
            "store-move --state verification failed for `{store}`: count {src_count} vs {dst_count}, digest {src_digest} vs {dst_digest}; local state was NOT deleted"
        )));
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    #[test]
    fn a_dropped_state_move_lock_is_free_while_another_thread_spawns() {
        struct Stop(Arc<AtomicBool>);
        impl Drop for Stop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let state_dir = dir.path().join("state");
        let stop = Stop(Arc::new(AtomicBool::new(false)));
        let spawner = std::thread::spawn({
            let stop = Arc::clone(&stop.0);
            move || {
                let mut spawned = 0_u32;
                while !stop.load(Ordering::Relaxed) {
                    if std::process::Command::new("true").status().is_ok() {
                        spawned += 1;
                    }
                }
                spawned
            }
        });

        let mut held_after_drop = 0_u32;
        for _ in 0..2_000 {
            drop(acquire_state_move_lock(&state_dir).unwrap());
            if umbel_store_embedded::state::acquire_state_write_guard(&state_dir, "test").is_err() {
                held_after_drop += 1;
                let deadline = Instant::now() + Duration::from_secs(5);
                while umbel_store_embedded::state::acquire_state_write_guard(&state_dir, "test")
                    .is_err()
                {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::yield_now();
                }
            }
        }

        drop(stop);
        assert!(spawner.join().unwrap() > 0, "no child was spawned");
        assert_eq!(held_after_drop, 0, "drops whose lock was still held");
    }
}

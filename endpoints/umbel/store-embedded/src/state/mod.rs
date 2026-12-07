//! Embedded implementations of [`umbel_store::state`] host-state traits (phase 6 specification,
//! sections 3.1, 5.2 and 5.3; D133, D145), each over the file the host already keeps:
//!
//! - [`SqliteNonces`] (`NonceStore`) — `state/shared/nonces.sqlite3`
//! - [`SqliteLimits`] (`LimitStore`) — `state/shared/limits.sqlite3`
//! - [`SqlitePerson`] (`PersonStore`) — `state/shared/person.sqlite3`
//! - [`SqliteUsage`] (`UsageStore`) — `state/usage/usage.sqlite3`
//! - [`SqliteTasks`] (`TaskStore`) — `state/shared/tasks.sqlite3`
//! - [`FileKeys`] (`KeyStore`) — `state/keys/<name>.key` and `state/keys/<name>.token`
//! - [`FileCursors`] (`CursorStore`) — `state/spaces/<space>/cursors/<cursor-key>.json`
//! - [`FileEventLog`] (`EventLog`) — `state/journal.jsonl`, `state/journal/`, `state/lock` and
//!   each `state/spaces/<space>/` stream, index, lock and pending marks
//!
//! The SQLite stores need the `sqlite` feature; the three file stores are in every build, because
//! every host build keeps keys, cursors and its journal. The host has no other copy of any of
//! these files' code (#3284).

mod cursors;
pub mod events;
mod keys;
#[cfg(feature = "sqlite")]
mod limits;
#[cfg(feature = "sqlite")]
mod nonces;
#[cfg(feature = "sqlite")]
mod person;
#[cfg(feature = "sqlite")]
mod tasks;
#[cfg(feature = "sqlite")]
mod usage;

pub use cursors::FileCursors;
pub use events::{FileEventLog, JournalOptions, JournalSync};
pub use keys::FileKeys;
#[cfg(feature = "sqlite")]
pub use limits::SqliteLimits;
#[cfg(feature = "sqlite")]
pub use nonces::SqliteNonces;
#[cfg(feature = "sqlite")]
pub use person::{ExportedLogin, SqlitePerson};
#[cfg(feature = "sqlite")]
pub use tasks::SqliteTasks;
#[cfg(feature = "sqlite")]
pub use usage::SqliteUsage;

#[cfg(feature = "sqlite")]
use std::path::Path;
#[cfg(feature = "sqlite")]
use std::time::{Duration, Instant};

#[cfg(feature = "sqlite")]
use rusqlite::{Connection, ErrorCode};

#[cfg(feature = "sqlite")]
use crate::busy::set_busy_timeout;
use umbel_store::state::{StateError, StateResult};

/// Relative path under `state/` of the exclusive OS lock held across `store-move --state`.
pub const STATE_MOVE_LOCK_REL: &str = "locks/state-move.lock";

/// Relative path under `state/` of the shared/exclusive OS lock fencing live `single`-mode
/// servers (`HttpServer::serve`, `Host::serve_stdio`) against `store-move --state`.
pub const SINGLE_SERVE_LOCK_REL: &str = "locks/single-serve.lock";

/// Relative path under `state/` of the durable in-progress state-move reservation marker.
pub const STATE_MOVE_MARKER_REL: &str = "state-move.json";

/// Relative path under `state/` of the durable completed-cutover fence written before releasing
/// `state/state-move.json` so `single`-mode hosts and embedded writers refuse re-entry after
/// cutover while `shared` deployments allow this regular file (section 6.4).
pub const STATE_CUTOVER_MARKER_REL: &str = "state-moved.json";

/// Return `true` if `path` exists (including a dangling symlink) OR `symlink_metadata` fails with
/// any error other than `NotFound` (fail closed on permission/I/O errors).
fn marker_present_fail_closed(path: &std::path::Path) -> bool {
    !matches!(
        std::fs::symlink_metadata(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound
    )
}

/// Whether `state_dir` is fenced by a completed cutover (`state/state-moved.json`). Uses
/// `symlink_metadata` and fails closed on dangling symlinks or non-`NotFound` I/O errors.
#[must_use]
pub fn state_cutover_fenced(state_dir: &std::path::Path) -> bool {
    marker_present_fail_closed(&state_dir.join(STATE_CUTOVER_MARKER_REL))
}

/// Whether `state_dir` is fenced against `single`-mode local state writes by either an
/// in-progress move (`state/state-move.json`) or a completed cutover (`state/state-moved.json`).
/// Uses `symlink_metadata` and fails closed on dangling symlinks or non-`NotFound` I/O errors.
#[must_use]
pub fn state_move_fenced(state_dir: &std::path::Path) -> bool {
    marker_present_fail_closed(&state_dir.join(STATE_MOVE_MARKER_REL))
        || state_cutover_fenced(state_dir)
}

/// Shared OS lock guard held by every local state writer (`FileKeys`, `FileCursors`,
/// `FileEventLog`, workspace state initialization, and all five SQLite state stores) so
/// `store-move --state`'s exclusive lock on `state/locks/state-move.lock` freezes ALL local writes
/// — including first-time creation of absent key files, SQLite databases, and cursor files — and
/// every writer fails closed once `state/state-move.json` or `state/state-moved.json` is written.
pub struct StateMoveWriteGuard {
    _file: std::fs::File,
}

/// OS lock guard fencing live `single`-mode servers against `store-move --state`:
/// - Each live `single`-mode server (`HttpServer::serve`, `Host::serve_stdio`) holds a shared
///   lock via [`acquire_single_serve_guard`] (concurrent listeners do not conflict).
/// - `store-move --state` takes an exclusive non-blocking lock via [`try_lock_no_single_serve`],
///   refusing to migrate while any `single`-mode server is running.
pub struct SingleServeGuard {
    _file: std::fs::File,
}

/// Acquire the shared `single`-mode serve guard for `state_dir`, failing closed if a state move
/// is active (`state/locks/single-serve.lock` held exclusively), in progress
/// (`state/state-move.json`), or already cut over (`state/state-moved.json`).
///
/// # Errors
/// [`StateError::Conflict`] if `store-move --state` is running or cutover has started/completed;
/// [`StateError::Failed`] on I/O error.
pub fn acquire_single_serve_guard(state_dir: &std::path::Path) -> StateResult<SingleServeGuard> {
    if state_move_fenced(state_dir) {
        return Err(StateError::Conflict(
            "single-mode serve refused: host state is being moved or has been moved to a shared backend"
                .to_owned(),
        ));
    }
    let file = open_state_lock_file_nofollow(state_dir, SINGLE_SERVE_LOCK_REL, "single-serve")?;
    file.try_lock_shared().map_err(|_| {
        StateError::Conflict(
            "single-mode serve refused: `store-move --state` is currently migrating this workspace"
                .to_owned(),
        )
    })?;
    if state_move_fenced(state_dir) {
        return Err(StateError::Conflict(
            "single-mode serve refused: host state is being moved or has been moved to a shared backend"
                .to_owned(),
        ));
    }
    Ok(SingleServeGuard { _file: file })
}

/// Open `state_dir/locks/<lock_name>` for read/write creation strictly without following symlinks
/// on `state_dir`, `state_dir/locks`, or `<lock_name>` itself, so workspace/state locks can never
/// create or lock files outside the workspace.
fn open_state_lock_file_nofollow(
    state_dir: &std::path::Path,
    lock_rel: &str,
    store: &'static str,
) -> StateResult<std::fs::File> {
    let lock_name = lock_rel.strip_prefix("locks/").unwrap_or(lock_rel);
    #[cfg(unix)]
    {
        use rustix::fs::{CWD, Mode, OFlags, mkdirat, openat};
        use rustix::io::Errno;

        let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let state_fd = match openat(CWD, state_dir, dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => {
                std::fs::create_dir_all(state_dir).map_err(|e| {
                    state_failed(store, format!("create {}: {e}", state_dir.display()))
                })?;
                openat(CWD, state_dir, dir_flags, Mode::empty()).map_err(|err| match err {
                    Errno::LOOP | Errno::NOTDIR => state_failed(
                        store,
                        format!(
                            "refusing to use symlink or non-directory `{}`",
                            state_dir.display()
                        ),
                    ),
                    other => state_failed(store, format!("open {}: {other}", state_dir.display())),
                })?
            }
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(state_failed(
                    store,
                    format!(
                        "refusing to use symlink or non-directory `{}`",
                        state_dir.display()
                    ),
                ));
            }
            Err(other) => {
                return Err(state_failed(
                    store,
                    format!("open {}: {other}", state_dir.display()),
                ));
            }
        };
        let locks_fd = match openat(&state_fd, "locks", dir_flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => {
                match mkdirat(&state_fd, "locks", Mode::from_bits_truncate(0o700)) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(other) => {
                        return Err(state_failed(
                            store,
                            format!("create {}/locks: {other}", state_dir.display()),
                        ));
                    }
                }
                openat(&state_fd, "locks", dir_flags, Mode::empty()).map_err(|err| match err {
                    Errno::LOOP | Errno::NOTDIR => state_failed(
                        store,
                        format!(
                            "refusing to use symlink or non-directory `{}/locks`",
                            state_dir.display()
                        ),
                    ),
                    other => state_failed(
                        store,
                        format!("open {}/locks: {other}", state_dir.display()),
                    ),
                })?
            }
            Err(Errno::LOOP | Errno::NOTDIR) => {
                return Err(state_failed(
                    store,
                    format!(
                        "refusing to use symlink or non-directory `{}/locks`",
                        state_dir.display()
                    ),
                ));
            }
            Err(other) => {
                return Err(state_failed(
                    store,
                    format!("open {}/locks: {other}", state_dir.display()),
                ));
            }
        };
        let mut retries = 0u8;
        let fd = loop {
            match openat(
                &locks_fd,
                lock_name,
                OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::from_bits_truncate(0o600),
            ) {
                Ok(fd) => break fd,
                Err(Errno::EXIST) => match openat(
                    &locks_fd,
                    lock_name,
                    OFlags::RDWR | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                ) {
                    Ok(fd) => break fd,
                    Err(Errno::NOENT) if retries < 8 => {
                        retries += 1;
                        continue;
                    }
                    Err(Errno::LOOP) => {
                        return Err(state_failed(
                            store,
                            format!(
                                "refusing to lock symlink `{}/{lock_rel}`",
                                state_dir.display()
                            ),
                        ));
                    }
                    Err(other) => {
                        return Err(state_failed(
                            store,
                            format!("open {}/{lock_rel}: {other}", state_dir.display()),
                        ));
                    }
                },
                Err(Errno::NOENT) if retries < 8 => {
                    retries += 1;
                    continue;
                }
                Err(Errno::LOOP) => {
                    return Err(state_failed(
                        store,
                        format!(
                            "refusing to lock symlink `{}/{lock_rel}`",
                            state_dir.display()
                        ),
                    ));
                }
                Err(other) => {
                    return Err(state_failed(
                        store,
                        format!("open {}/{lock_rel}: {other}", state_dir.display()),
                    ));
                }
            }
        };
        Ok(std::fs::File::from(fd))
    }
    #[cfg(not(unix))]
    {
        let check_or_create_dir = |dir: &std::path::Path| -> StateResult<()> {
            match std::fs::symlink_metadata(dir) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(state_failed(
                            store,
                            format!(
                                "refusing to use symlink or non-directory `{}`",
                                dir.display()
                            ),
                        ));
                    }
                    Ok(())
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => std::fs::create_dir_all(dir)
                    .map_err(|err| state_failed(store, format!("create {}: {err}", dir.display()))),
                Err(e) => Err(state_failed(store, format!("stat {}: {e}", dir.display()))),
            }
        };
        check_or_create_dir(state_dir)?;
        let locks_dir = state_dir.join("locks");
        check_or_create_dir(&locks_dir)?;
        #[cfg(windows)]
        let (_state_pin, _locks_pin) = {
            use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
            let pin_dir = |dir: &std::path::Path| -> StateResult<std::fs::File> {
                // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT without
                // FILE_SHARE_DELETE pins the directory against rename/replace/delete during lock-file open.
                let h = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x0200_0000 | 0x0020_0000)
                    .share_mode(0x0000_0001 | 0x0000_0002)
                    .open(dir)
                    .map_err(|e| state_failed(store, format!("pin {}: {e}", dir.display())))?;
                let meta = h
                    .metadata()
                    .map_err(|e| state_failed(store, format!("metadata {}: {e}", dir.display())))?;
                if (meta.file_attributes() & 0x0400) != 0 || !meta.is_dir() {
                    return Err(state_failed(
                        store,
                        format!("refusing symlink/non-dir `{}`", dir.display()),
                    ));
                }
                Ok(h)
            };
            (pin_dir(state_dir)?, pin_dir(&locks_dir)?)
        };
        let lock_path = locks_dir.join(lock_name);
        let check_not_symlink = || -> StateResult<()> {
            if let Ok(meta) = std::fs::symlink_metadata(&lock_path) {
                if meta.file_type().is_symlink() {
                    return Err(state_failed(
                        store,
                        format!("refusing to lock symlink `{}`", lock_path.display()),
                    ));
                }
                if !meta.is_file() {
                    return Err(state_failed(
                        store,
                        format!("refusing to lock non-file `{}`", lock_path.display()),
                    ));
                }
            }
            Ok(())
        };
        let mut retries = 0u8;
        loop {
            check_not_symlink()?;
            let mut create_opts = std::fs::OpenOptions::new();
            create_opts.read(true).write(true).create_new(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt as _;
                // FILE_FLAG_OPEN_REPARSE_POINT: never follow symlinks/junctions at open time.
                create_opts.custom_flags(0x0020_0000);
            }
            match create_opts.open(&lock_path) {
                Ok(file) => return Ok(file),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    check_not_symlink()?;
                    let mut open_opts = std::fs::OpenOptions::new();
                    open_opts.read(true).write(true);
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::OpenOptionsExt as _;
                        open_opts.custom_flags(0x0020_0000);
                    }
                    match open_opts.open(&lock_path) {
                        Ok(file) => {
                            let meta = file.metadata().map_err(|e| {
                                state_failed(
                                    store,
                                    format!("metadata {}: {e}", lock_path.display()),
                                )
                            })?;
                            #[cfg(windows)]
                            {
                                use std::os::windows::fs::MetadataExt as _;
                                // FILE_ATTRIBUTE_REPARSE_POINT = 0x0400.
                                if (meta.file_attributes() & 0x0400) != 0 {
                                    return Err(state_failed(
                                        store,
                                        format!(
                                            "refusing to lock symlink/reparse point `{}`",
                                            lock_path.display()
                                        ),
                                    ));
                                }
                            }
                            if !meta.is_file() {
                                return Err(state_failed(
                                    store,
                                    format!("refusing to lock non-file `{}`", lock_path.display()),
                                ));
                            }
                            return Ok(file);
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound && retries < 8 => {
                            retries += 1;
                            continue;
                        }
                        Err(e) => {
                            return Err(state_failed(
                                store,
                                format!("open {}: {e}", lock_path.display()),
                            ));
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound && retries < 8 => {
                    retries += 1;
                    continue;
                }
                Err(err) => {
                    return Err(state_failed(
                        store,
                        format!("open {}: {err}", lock_path.display()),
                    ));
                }
            }
        }
    }
}

/// Acquire the exclusive single-serve lock during `store-move --state` or `store-move-abort --state`
/// to prove no `single`-mode server (`serve --http` or `serve --mcp`) is currently running.
///
/// # Errors
/// [`StateError::Conflict`] if a `single`-mode server currently holds the shared lock.
pub fn try_lock_no_single_serve(state_dir: &std::path::Path) -> StateResult<SingleServeGuard> {
    let file = open_state_lock_file_nofollow(state_dir, SINGLE_SERVE_LOCK_REL, "state-move")?;
    file.try_lock().map_err(|_| {
        StateError::Conflict(
            "a single-mode umbel server is currently running on this workspace; stop all single-mode servers before running `store-move --state`"
                .to_owned(),
        )
    })?;
    Ok(SingleServeGuard { _file: file })
}

/// Acquire the shared local-state write guard for `state_dir`, failing with
/// [`StateError::Timeout`] if `store-move --state` holds the exclusive lock or has persisted
/// `state/state-move.json` or `state/state-moved.json`.
///
/// # Errors
/// [`StateError::Timeout`] while a state move is active, reserved, or completed;
/// [`StateError::Failed`] on I/O error.
pub fn acquire_state_write_guard(
    state_dir: &std::path::Path,
    store: &'static str,
) -> StateResult<StateMoveWriteGuard> {
    if state_move_fenced(state_dir) {
        return Err(StateError::Timeout { store });
    }
    let file = open_state_lock_file_nofollow(state_dir, STATE_MOVE_LOCK_REL, store)?;
    file.try_lock_shared()
        .map_err(|_| StateError::Timeout { store })?;
    // Re-check markers AFTER acquiring the shared lock to close any TOCTOU window.
    if state_move_fenced(state_dir) {
        return Err(StateError::Timeout { store });
    }
    Ok(StateMoveWriteGuard { _file: file })
}

/// Acquire the shared `state/locks/state-move.lock` guard while failing closed if cutover has
/// completed (`state/state-moved.json`) or a live `store-move --state` holds the exclusive lock.
/// Unlike [`acquire_state_write_guard`], this permits `state/state-move.json` to exist; callers
/// that restrict writes to the `copy` phase validate the marker's phase while holding the guard.
///
/// # Errors
/// [`StateError::Timeout`] while a live move holds the exclusive lock or cutover has completed;
/// [`StateError::Failed`] on I/O error.
pub fn acquire_state_cutover_guard(
    state_dir: &std::path::Path,
    store: &'static str,
) -> StateResult<StateMoveWriteGuard> {
    if state_cutover_fenced(state_dir) {
        return Err(StateError::Timeout { store });
    }
    let file = open_state_lock_file_nofollow(state_dir, STATE_MOVE_LOCK_REL, store)?;
    file.try_lock_shared()
        .map_err(|_| StateError::Timeout { store })?;
    if state_cutover_fenced(state_dir) {
        return Err(StateError::Timeout { store });
    }
    Ok(StateMoveWriteGuard { _file: file })
}

#[cfg(feature = "sqlite")]
pub(crate) fn acquire_sqlite_write_guard(
    db_path: &Path,
    store: &'static str,
) -> StateResult<Option<StateMoveWriteGuard>> {
    let Some(parent) = db_path.parent() else {
        return Ok(None);
    };
    let parent_name = parent.file_name().and_then(|n| n.to_str());
    if !matches!(parent_name, Some("shared" | "usage")) {
        return Ok(None);
    }
    let Some(state_dir) = parent.parent() else {
        return Ok(None);
    };
    if parent_name == Some("usage") && !state_dir.is_dir() {
        return Err(state_failed(
            store,
            "the workspace's state directory does not exist",
        ));
    }
    acquire_state_write_guard(state_dir, store).map(Some)
}

#[cfg(feature = "sqlite")]
pub(crate) fn read_user_version(store: &'static str, conn: &Connection) -> StateResult<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| map_sql_state(store, &e))
}

/// Verify that a `user_version == 0` SQLite database truly has zero user objects in
/// `sqlite_master` before treating it as an empty placeholder during `store-move --state` export.
#[cfg(feature = "sqlite")]
pub(crate) fn ensure_empty_v0(store: &'static str, conn: &Connection) -> StateResult<()> {
    let user_objects: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| map_sql_state(store, &e))?;
    if user_objects != 0 {
        return Err(StateError::Corrupt {
            store,
            message: format!(
                "version-0 {store} database contains {user_objects} unexpected user object(s); refusing to treat as empty"
            ),
        });
    }
    Ok(())
}

/// Holds a SQLite `BEGIN IMMEDIATE` single-writer transaction on an existing SQLite state file
/// so no other process can commit new rows while `store-move --state` exports, verifies, and
/// cuts over to PostgreSQL (while readers such as `export_all` remain unobstructed).
#[cfg(feature = "sqlite")]
pub struct SqliteWriteFreeze {
    _conn: Connection,
    subdir: String,
    filename: String,
    #[cfg(any(unix, windows))]
    identity: (i128, i128),
}

#[cfg(feature = "sqlite")]
impl SqliteWriteFreeze {
    /// Acquire a `BEGIN IMMEDIATE` writer freeze on `state_dir/<subdir>/<filename>` if the file
    /// exists, enforcing no-symlink boundary checks via `O_DIRECTORY | O_NOFOLLOW` directory
    /// traversal, `statat(..., SYMLINK_NOFOLLOW)` metadata checks (NEVER opening/closing a
    /// duplicate descriptor on the database or `-shm` file, which would drop POSIX `fcntl` locks),
    /// and SQLite's `SQLITE_OPEN_READ_WRITE | SQLITE_OPEN_NO_MUTEX | SQLITE_OPEN_NOFOLLOW`
    /// (without `SQLITE_OPEN_CREATE`).
    ///
    /// # Errors
    /// [`StateError::Invalid`] if `state_dir`, `subdir`, `filename`, or any WAL/SHM/journal
    /// sidecar is a symlink, unexpected file type, or changed identity across open;
    /// [`StateError::Timeout`] if another writer holds the SQLite database past `lock_timeout_ms`;
    /// or [`StateError::Failed`] on open/SQLite error.
    pub fn lock_under_state_dir(
        state_dir: &Path,
        subdir: &str,
        filename: &str,
        lock_timeout_ms: u64,
    ) -> StateResult<Option<Self>> {
        check_blocking("state-move")?;
        if subdir.contains(['/', '\\'])
            || subdir == "."
            || subdir == ".."
            || filename.contains(['/', '\\'])
            || filename == "."
            || filename == ".."
        {
            return Err(StateError::invalid(format!(
                "invalid SQLite state path component `{subdir}/{filename}`"
            )));
        }
        let sidecars = [
            format!("{filename}-wal"),
            format!("{filename}-shm"),
            format!("{filename}-journal"),
        ];
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
            | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;

        #[cfg(unix)]
        {
            use rustix::fs::{AtFlags, CWD, FileType, Mode, OFlags, fstat, openat, statat};
            use rustix::io::Errno;

            let open_dir_nofollow =
                |parent: rustix::fd::BorrowedFd<'_>,
                 path: &Path,
                 label: &str|
                 -> StateResult<Option<(rustix::fd::OwnedFd, i128, i128)>> {
                    match openat(
                        parent,
                        path,
                        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                        Mode::empty(),
                    ) {
                        Ok(fd) => {
                            let st = fstat(&fd).map_err(|e| state_failed("state-move", e))?;
                            Ok(Some((fd, i128::from(st.st_dev), i128::from(st.st_ino))))
                        }
                        Err(Errno::NOENT) => Ok(None),
                        Err(Errno::LOOP) => Err(StateError::invalid(format!(
                            "refusing to freeze SQLite state through symlink `{label}`"
                        ))),
                        Err(Errno::NOTDIR) => Err(StateError::invalid(format!(
                            "unexpected non-directory `{label}`"
                        ))),
                        Err(other) => {
                            Err(state_failed("state-move", format!("open {label}: {other}")))
                        }
                    }
                };
            // IMPORTANT: Use `statat(..., SYMLINK_NOFOLLOW)` rather than `openat`/`close` so we
            // NEVER open and close a separate file descriptor on the database or `-shm` file in
            // this process (closing any fd for an inode drops all POSIX `fcntl` locks held by
            // SQLite on that file!).
            let stat_regular_nofollow = |sub_fd: rustix::fd::BorrowedFd<'_>,
                                         name: &str,
                                         label: &str|
             -> StateResult<Option<(i128, i128)>> {
                match statat(sub_fd, name, AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(st) => {
                        let ft = FileType::from_raw_mode(st.st_mode);
                        if ft == FileType::Symlink {
                            return Err(StateError::invalid(format!(
                                "refusing to freeze symlink `{label}`"
                            )));
                        }
                        if ft != FileType::RegularFile {
                            return Err(StateError::invalid(format!(
                                "unexpected non-file `{label}`"
                            )));
                        }
                        Ok(Some((i128::from(st.st_dev), i128::from(st.st_ino))))
                    }
                    Err(Errno::NOENT) => Ok(None),
                    Err(other) => Err(state_failed("state-move", format!("stat {label}: {other}"))),
                }
            };
            let check_sidecars = |sub_fd: rustix::fd::BorrowedFd<'_>| -> StateResult<()> {
                for sc in &sidecars {
                    let _ = stat_regular_nofollow(
                        sub_fd,
                        sc.as_str(),
                        &format!("state/{subdir}/{sc}"),
                    )?;
                }
                Ok(())
            };

            let Some((state_fd, state_dev, state_ino)) =
                open_dir_nofollow(CWD, state_dir, "state")?
            else {
                return Ok(None);
            };
            // Resolve OS-level ancestor symlinks (e.g. macOS `/var` -> `/private/var`) ONLY after
            // verifying `state_dir` itself is a real directory via `O_NOFOLLOW`, so SQLite's
            // `SQLITE_OPEN_NOFOLLOW` accepts the path while still rejecting symlinks under `state/`.
            let canon_state = std::fs::canonicalize(state_dir)
                .map_err(|e| state_failed("state-move", format!("canonicalize state: {e}")))?;
            let Some((_canon_fd, canon_dev, canon_ino)) =
                open_dir_nofollow(CWD, &canon_state, "state")?
            else {
                return Err(StateError::invalid(
                    "state directory disappeared during canonicalization".to_owned(),
                ));
            };
            if (canon_dev, canon_ino) != (state_dev, state_ino) {
                return Err(StateError::invalid(
                    "state directory changed identity during canonicalization".to_owned(),
                ));
            }
            let db_path = canon_state.join(subdir).join(filename);
            let Some((sub_fd, sub_dev, sub_ino)) = open_dir_nofollow(
                rustix::fd::AsFd::as_fd(&state_fd),
                Path::new(subdir),
                &format!("state/{subdir}"),
            )?
            else {
                return Ok(None);
            };
            let Some((db_dev, db_ino)) = stat_regular_nofollow(
                rustix::fd::AsFd::as_fd(&sub_fd),
                filename,
                &format!("state/{subdir}/{filename}"),
            )?
            else {
                return Ok(None);
            };
            check_sidecars(rustix::fd::AsFd::as_fd(&sub_fd))?;

            let conn = open_patiently("state-move", lock_timeout_ms, || {
                let conn = Connection::open_with_flags(&db_path, flags)
                    .map_err(|e| map_sql_state("state-move", &e))?;
                set_busy_timeout(&conn, Duration::from_millis(lock_timeout_ms.max(1)))
                    .map_err(|e| map_sql_state("state-move", &e))?;
                Ok(conn)
            })?;
            conn.execute_batch("BEGIN IMMEDIATE;")
                .map_err(|e| map_sql_state("state-move", &e))?;

            // Re-verify parent directories, target file inode, and sidecars via `statat` only
            // (never opening/closing the locked files!) while holding `BEGIN IMMEDIATE`.
            let Some((state_fd2, state_dev2, state_ino2)) =
                open_dir_nofollow(CWD, state_dir, "state")?
            else {
                return Err(StateError::invalid(
                    "state directory disappeared during SQLite freeze".to_owned(),
                ));
            };
            let Some((sub_fd2, sub_dev2, sub_ino2)) = open_dir_nofollow(
                rustix::fd::AsFd::as_fd(&state_fd2),
                Path::new(subdir),
                &format!("state/{subdir}"),
            )?
            else {
                return Err(StateError::invalid(format!(
                    "state/{subdir} disappeared during SQLite freeze"
                )));
            };
            let Some((db_dev2, db_ino2)) = stat_regular_nofollow(
                rustix::fd::AsFd::as_fd(&sub_fd2),
                filename,
                &format!("state/{subdir}/{filename}"),
            )?
            else {
                return Err(StateError::invalid(format!(
                    "SQLite database `state/{subdir}/{filename}` disappeared during freeze"
                )));
            };
            if (state_dev, state_ino) != (state_dev2, state_ino2)
                || (sub_dev, sub_ino) != (sub_dev2, sub_ino2)
                || (db_dev, db_ino) != (db_dev2, db_ino2)
            {
                return Err(StateError::invalid(format!(
                    "SQLite state path `state/{subdir}/{filename}` changed identity during freeze"
                )));
            }
            check_sidecars(rustix::fd::AsFd::as_fd(&sub_fd2))?;
            // Confirm SQLite's own `main` database path resolves to the exact same inode.
            let reported_path: String = conn
                .query_row(
                    "SELECT file FROM pragma_database_list WHERE name = 'main'",
                    [],
                    |row| row.get(0),
                )
                .map_err(|e| map_sql_state("state-move", &e))?;
            let reported_st = statat(CWD, Path::new(&reported_path), AtFlags::SYMLINK_NOFOLLOW)
                .map_err(|e| {
                    StateError::invalid(format!(
                        "SQLite reported main path `{reported_path}` is invalid: {e}"
                    ))
                })?;
            if (
                i128::from(reported_st.st_dev),
                i128::from(reported_st.st_ino),
            ) != (db_dev, db_ino)
            {
                return Err(StateError::invalid(format!(
                    "SQLite opened `{reported_path}` which does not match workspace `state/{subdir}/{filename}`"
                )));
            }
            Ok(Some(Self {
                _conn: conn,
                subdir: subdir.to_owned(),
                filename: filename.to_owned(),
                identity: (db_dev, db_ino),
            }))
        }

        #[cfg(not(unix))]
        {
            let db_path = state_dir.join(subdir).join(filename);
            let check_tree = || -> StateResult<bool> {
                let check_dir = |p: &Path, label: &str| -> StateResult<bool> {
                    match std::fs::symlink_metadata(p) {
                        Ok(m) if m.file_type().is_symlink() => Err(StateError::invalid(format!(
                            "refusing to freeze SQLite state through symlink `{label}`"
                        ))),
                        Ok(m) if !m.is_dir() => Err(StateError::invalid(format!(
                            "unexpected non-directory `{label}`"
                        ))),
                        Ok(_) => Ok(true),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                        Err(e) => Err(state_failed("state-move", e)),
                    }
                };
                if !check_dir(state_dir, "state")? {
                    return Ok(false);
                }
                let sub = state_dir.join(subdir);
                if !check_dir(&sub, &format!("state/{subdir}"))? {
                    return Ok(false);
                }
                match std::fs::symlink_metadata(&db_path) {
                    Ok(m) if m.file_type().is_symlink() => {
                        return Err(StateError::invalid(format!(
                            "refusing to freeze symlinked SQLite database `state/{subdir}/{filename}`"
                        )));
                    }
                    Ok(m) if !m.is_file() => {
                        return Err(StateError::invalid(format!(
                            "unexpected non-file `state/{subdir}/{filename}`"
                        )));
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                    Err(e) => return Err(state_failed("state-move", e)),
                }
                for sc in &sidecars {
                    let sp = sub.join(sc);
                    match std::fs::symlink_metadata(&sp) {
                        Ok(m) if m.file_type().is_symlink() => {
                            return Err(StateError::invalid(format!(
                                "refusing to freeze SQLite sidecar symlink `state/{subdir}/{sc}`"
                            )));
                        }
                        Ok(m) if !m.is_file() => {
                            return Err(StateError::invalid(format!(
                                "unexpected non-file `state/{subdir}/{sc}`"
                            )));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(state_failed("state-move", e)),
                    }
                }
                Ok(true)
            };
            if !check_tree()? {
                return Ok(None);
            }
            #[cfg(windows)]
            let win_file_id = |p: &Path| -> StateResult<(i128, i128)> {
                use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
                // FILE_FLAG_OPEN_REPARSE_POINT + full sharing so we read the exact NTFS file
                // identity without obstructing SQLite's own open or following symlinks.
                let h = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x0020_0000)
                    .share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004)
                    .open(p)
                    .map_err(|e| {
                        state_failed("state-move", format!("open {}: {e}", p.display()))
                    })?;
                let meta = h.metadata().map_err(|e| state_failed("state-move", e))?;
                if (meta.file_attributes() & 0x0400) != 0 || !meta.is_file() {
                    return Err(StateError::invalid(format!(
                        "refusing to freeze symlink or non-regular SQLite database `state/{subdir}/{filename}`"
                    )));
                }
                let (vol, idx) = umbel_windows::file_id::file_id(&h)
                    .map_err(|e| state_failed("state-move", format!("file_id: {e}")))?;
                Ok((i128::from(vol), i128::from(idx)))
            };
            #[cfg(windows)]
            let pre_id = win_file_id(&db_path)?;
            let conn = open_patiently("state-move", lock_timeout_ms, || {
                let conn = Connection::open_with_flags(&db_path, flags)
                    .map_err(|e| map_sql_state("state-move", &e))?;
                set_busy_timeout(&conn, Duration::from_millis(lock_timeout_ms.max(1)))
                    .map_err(|e| map_sql_state("state-move", &e))?;
                Ok(conn)
            })?;
            // On Windows, acquire SQLite `EXCLUSIVE` locking mode + `BEGIN EXCLUSIVE` so cleanup
            // can checkpoint, switch `journal_mode = MEMORY`, and hash the exact final file bytes
            // while retaining the exclusive lock — ensuring `drop(conn)` writes zero bytes and
            // any waiting writer that commits afterwards changes the file digest.
            #[cfg(windows)]
            {
                conn.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;")
                    .map_err(|e| map_sql_state("state-move", &e))?;
            }
            #[cfg(not(windows))]
            conn.execute_batch("BEGIN IMMEDIATE;")
                .map_err(|e| map_sql_state("state-move", &e))?;
            if !check_tree()? {
                return Err(StateError::invalid(format!(
                    "SQLite state path `state/{subdir}/{filename}` disappeared during freeze"
                )));
            }
            #[cfg(windows)]
            let identity = {
                let post_id = win_file_id(&db_path)?;
                if post_id != pre_id {
                    return Err(StateError::invalid(format!(
                        "SQLite state path `state/{subdir}/{filename}` changed identity during freeze"
                    )));
                }
                post_id
            };
            Ok(Some(Self {
                _conn: conn,
                subdir: subdir.to_owned(),
                filename: filename.to_owned(),
                #[cfg(windows)]
                identity,
            }))
        }
    }

    /// Relative path under `state/` (e.g. `"shared/nonces.sqlite3"`).
    #[must_use]
    pub fn rel_path(&self) -> String {
        format!("{}/{}", self.subdir, self.filename)
    }

    /// Verified OS file identity captured when the `BEGIN IMMEDIATE` freeze was acquired:
    /// `(st_dev, st_ino)` on Unix or `(volume_serial, file_index)` on Windows.
    #[cfg(any(unix, windows))]
    #[must_use]
    pub fn verified_inode(&self) -> (i128, i128) {
        self.identity
    }

    /// Checkpoint and transition this exclusively locked SQLite database out of WAL mode
    /// (`PRAGMA locking_mode = EXCLUSIVE; ROLLBACK; PRAGMA wal_checkpoint(TRUNCATE);
    /// PRAGMA journal_mode = MEMORY;`) immediately before closing the handle for verified
    /// handle-bound deletion on Windows.
    ///
    /// Because `EXCLUSIVE` locking mode retains the exclusive lock across `ROLLBACK`, no other
    /// writer can interleave during checkpointing or hashing, and the subsequent `sqlite3_close`
    /// writes zero bytes so the captured SHA-256 remains exact unless a waiting writer commits
    /// after the handle closes.
    ///
    /// # Errors
    /// [`StateError`] if SQLite cannot retain the exclusive lock or checkpoint cleanly.
    pub fn prepare_clean_close_for_verified_delete(&self) -> StateResult<()> {
        check_blocking("state-move")?;
        // Read current locking mode (read-only PRAGMA is valid inside an active transaction).
        // On Windows, `lock_under_state_dir` already set `PRAGMA locking_mode = EXCLUSIVE` before
        // `BEGIN EXCLUSIVE`, so `ROLLBACK` releases the read-only transaction while RETAINING
        // SQLite's EXCLUSIVE lock. On non-Windows (unit tests), switch to EXCLUSIVE after ending
        // the transaction and re-acquire an EXCLUSIVE lock before checkpointing.
        let current_mode: String = self
            ._conn
            .query_row("PRAGMA locking_mode", [], |row| row.get(0))
            .map_err(|e| map_sql_state("state-move", &e))?;
        self._conn
            .execute_batch("ROLLBACK;")
            .map_err(|e| map_sql_state("state-move", &e))?;
        if !current_mode.eq_ignore_ascii_case("exclusive") {
            let mode: String = self
                ._conn
                .query_row("PRAGMA locking_mode = EXCLUSIVE", [], |row| row.get(0))
                .map_err(|e| map_sql_state("state-move", &e))?;
            if !mode.eq_ignore_ascii_case("exclusive") {
                return Err(StateError::Conflict(format!(
                    "failed to acquire EXCLUSIVE locking mode for `{}/{}` (got `{mode}`)",
                    self.subdir, self.filename
                )));
            }
            self._conn
                .execute_batch("BEGIN EXCLUSIVE; ROLLBACK;")
                .map_err(|e| map_sql_state("state-move", &e))?;
        }
        let (busy, _log, _checkpointed): (i64, i64, i64) = self
            ._conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(|e| map_sql_state("state-move", &e))?;
        if busy != 0 {
            return Err(StateError::Conflict(format!(
                "SQLite WAL checkpoint blocked by another connection for `{}/{}`",
                self.subdir, self.filename
            )));
        }
        // Switch directly from `WAL` to `MEMORY` while still holding SQLite's EXCLUSIVE lock:
        // SQLite removes `-wal`/`-shm`, updates the header cleanly without ever creating a
        // `-journal` file, and `drop(conn)` writes zero bytes so the captured SHA-256 remains
        // exact unless a waiting writer commits after the handle closes.
        let jm_mem: String = self
            ._conn
            .query_row("PRAGMA journal_mode = MEMORY", [], |row| row.get(0))
            .map_err(|e| map_sql_state("state-move", &e))?;
        if !jm_mem.eq_ignore_ascii_case("memory") {
            return Err(StateError::Conflict(format!(
                "failed to finalize `{}/{}` journal mode before close (got `{jm_mem}`)",
                self.subdir, self.filename
            )));
        }
        Ok(())
    }

    /// Re-verify (without opening/closing a duplicate descriptor on the locked SQLite file) that
    /// `state_dir/<subdir>/<filename>` still resolves without symlinks to the exact frozen file.
    ///
    /// # Errors
    /// [`StateError::Invalid`] if the directory tree or file disappeared, became a symlink, or
    /// changed `(st_dev, st_ino)` on Unix after the freeze was acquired.
    pub fn verify_path_identity(&self, state_dir: &Path) -> StateResult<()> {
        let sidecars = [
            format!("{}-wal", self.filename),
            format!("{}-shm", self.filename),
            format!("{}-journal", self.filename),
        ];
        #[cfg(unix)]
        {
            use rustix::fs::{AtFlags, CWD, FileType, Mode, OFlags, openat, statat};
            use rustix::io::Errno;

            let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            let state_fd = openat(CWD, state_dir, dir_flags, Mode::empty()).map_err(|e| {
                StateError::invalid(format!(
                    "state directory invalid before SQLite cleanup: {e}"
                ))
            })?;
            let sub_fd = openat(&state_fd, Path::new(&self.subdir), dir_flags, Mode::empty())
                .map_err(|e| {
                    StateError::invalid(format!(
                        "state/{} invalid before SQLite cleanup: {e}",
                        self.subdir
                    ))
                })?;
            let st = statat(&sub_fd, self.filename.as_str(), AtFlags::SYMLINK_NOFOLLOW).map_err(
                |e| {
                    StateError::invalid(format!(
                        "SQLite database `state/{}/{}` disappeared or invalid before cleanup: {e}",
                        self.subdir, self.filename
                    ))
                },
            )?;
            if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile {
                return Err(StateError::invalid(format!(
                    "SQLite database `state/{}/{}` is no longer a regular file",
                    self.subdir, self.filename
                )));
            }
            if (i128::from(st.st_dev), i128::from(st.st_ino)) != self.identity {
                return Err(StateError::invalid(format!(
                    "SQLite database `state/{}/{}` was replaced after freeze; refusing to verify or unlink replacement",
                    self.subdir, self.filename
                )));
            }
            for sc in &sidecars {
                match statat(&sub_fd, sc.as_str(), AtFlags::SYMLINK_NOFOLLOW) {
                    Ok(sc_st)
                        if FileType::from_raw_mode(sc_st.st_mode) == FileType::RegularFile => {}
                    Ok(_) => {
                        return Err(StateError::invalid(format!(
                            "SQLite sidecar `state/{}/{sc}` is not a regular file",
                            self.subdir
                        )));
                    }
                    Err(Errno::NOENT) => {}
                    Err(e) => {
                        return Err(state_failed("state-move", format!("stat {sc}: {e}")));
                    }
                }
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            for (p, label) in [
                (state_dir.to_path_buf(), "state".to_owned()),
                (
                    state_dir.join(&self.subdir),
                    format!("state/{}", self.subdir),
                ),
            ] {
                let m = std::fs::symlink_metadata(&p)
                    .map_err(|e| StateError::invalid(format!("{label} invalid: {e}")))?;
                if m.file_type().is_symlink() || !m.is_dir() {
                    return Err(StateError::invalid(format!(
                        "{label} is no longer a real directory"
                    )));
                }
            }
            let db_path = state_dir.join(&self.subdir).join(&self.filename);
            let m = std::fs::symlink_metadata(&db_path).map_err(|e| {
                StateError::invalid(format!(
                    "SQLite database `state/{}/{}` disappeared: {e}",
                    self.subdir, self.filename
                ))
            })?;
            if m.file_type().is_symlink() || !m.is_file() {
                return Err(StateError::invalid(format!(
                    "SQLite database `state/{}/{}` is no longer a regular file",
                    self.subdir, self.filename
                )));
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
                let h = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(0x0020_0000)
                    .share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004)
                    .open(&db_path)
                    .map_err(|e| {
                        StateError::invalid(format!(
                            "SQLite database `state/{}/{}` cannot be opened for identity check: {e}",
                            self.subdir, self.filename
                        ))
                    })?;
                let hm = h.metadata().map_err(|e| state_failed("state-move", e))?;
                if (hm.file_attributes() & 0x0400) != 0 || !hm.is_file() {
                    return Err(StateError::invalid(format!(
                        "SQLite database `state/{}/{}` is a symlink or non-regular file",
                        self.subdir, self.filename
                    )));
                }
                let (vol, idx) = umbel_windows::file_id::file_id(&h)
                    .map_err(|e| state_failed("state-move", format!("file_id: {e}")))?;
                if (i128::from(vol), i128::from(idx)) != self.identity {
                    return Err(StateError::invalid(format!(
                        "SQLite database `state/{}/{}` was replaced after freeze; refusing to verify or unlink replacement",
                        self.subdir, self.filename
                    )));
                }
            }
            for sc in &sidecars {
                let sp = state_dir.join(&self.subdir).join(sc);
                match std::fs::symlink_metadata(&sp) {
                    Ok(sm) if !sm.file_type().is_symlink() && sm.is_file() => {}
                    Ok(_) => {
                        return Err(StateError::invalid(format!(
                            "SQLite sidecar `state/{}/{sc}` is not a regular file",
                            self.subdir
                        )));
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(state_failed("state-move", e)),
                }
            }
            Ok(())
        }
    }

    /// Export all `nonces` rows directly from this frozen `BEGIN IMMEDIATE` connection.
    pub fn export_nonces(&self) -> StateResult<Vec<(String, i64, i64)>> {
        SqliteNonces::export_from_conn(&self._conn)
    }

    /// Export all `limits` rows directly from this frozen `BEGIN IMMEDIATE` connection.
    #[allow(clippy::type_complexity)]
    pub fn export_limits(
        &self,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        SqliteLimits::export_from_conn(&self._conn)
    }

    /// Export all `person` decisions & logins directly from this frozen `BEGIN IMMEDIATE` connection.
    pub fn export_person(
        &self,
    ) -> StateResult<(Vec<umbel_store::state::Decision>, Vec<ExportedLogin>)> {
        SqlitePerson::export_from_conn(&self._conn)
    }

    /// Export all `tasks` rows directly from this frozen `BEGIN IMMEDIATE` connection.
    pub fn export_tasks(&self) -> StateResult<Vec<umbel_store::state::TaskRecord>> {
        SqliteTasks::export_from_conn(&self._conn)
    }

    /// Export all `usage` records & drops directly from this frozen `BEGIN IMMEDIATE` connection.
    #[allow(clippy::type_complexity)]
    pub fn export_usage(&self) -> StateResult<(Vec<(i64, serde_json::Value)>, Vec<(i64, i64)>)> {
        SqliteUsage::export_from_conn(&self._conn)
    }

    /// Export `usage` sequence high-water mark directly from this frozen `BEGIN IMMEDIATE` connection.
    pub fn export_usage_high_water_seq(&self) -> StateResult<i64> {
        SqliteUsage::export_high_water_seq_from_conn(&self._conn)
    }
}

/// A space id: `^[a-z][a-z0-9-]{0,62}$`, never a path.
pub(crate) fn valid_space(space: &str) -> StateResult<()> {
    let mut chars = space.chars();
    let well_formed = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && space.len() <= 63
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if well_formed {
        Ok(())
    } else {
        Err(StateError::invalid(format!("`{space}` is not a space id")))
    }
}

/// Verify the current thread is allowed to run synchronous store I/O.
pub(crate) fn check_blocking(store: &'static str) -> StateResult<()> {
    umbel_store::blocking::check().map_err(|error| StateError::Invalid(format!("{store}: {error}")))
}

/// Map a `rusqlite::Error` to [`StateError`] for `store`.
#[cfg(feature = "sqlite")]
pub(crate) fn map_sql_state(store: &'static str, error: &rusqlite::Error) -> StateError {
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => StateError::Timeout { store },
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => StateError::Corrupt {
            store,
            message: error.to_string(),
        },
        _ => StateError::Failed {
            store,
            message: error.to_string(),
        },
    }
}

/// Construct a [`StateError::Failed`] for `store`.
pub(crate) fn state_failed(store: &'static str, error: impl std::fmt::Display) -> StateError {
    StateError::Failed {
        store,
        message: error.to_string(),
    }
}

/// Retry opening a SQLite database while another process holds the WAL-switch lock, up to
/// `lock_timeout_ms`.
#[cfg(feature = "sqlite")]
pub(crate) fn open_patiently(
    store: &'static str,
    lock_timeout_ms: u64,
    mut open: impl FnMut() -> StateResult<Connection>,
) -> StateResult<Connection> {
    let deadline = Instant::now() + Duration::from_millis(lock_timeout_ms.max(1));
    loop {
        match open() {
            Ok(conn) => return Ok(conn),
            Err(StateError::Timeout { .. }) => {
                if Instant::now() >= deadline {
                    return Err(StateError::Timeout { store });
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(StateError::Failed { message, .. })
                if message.contains("database is locked")
                    || message.contains("database is busy") =>
            {
                if Instant::now() >= deadline {
                    return Err(StateError::Timeout { store });
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(other) => return Err(other),
        }
    }
}

/// Open an existing SQLite state store read-only without running DDL or WAL-mode writes so
/// `store-move --state` can export snapshots while [`SqliteWriteFreeze`] holds `BEGIN IMMEDIATE`.
#[cfg(feature = "sqlite")]
pub(crate) fn open_readonly(
    store: &'static str,
    path: &Path,
    lock_timeout_ms: u64,
) -> StateResult<Connection> {
    use rusqlite::OpenFlags;
    open_patiently(store, lock_timeout_ms, || {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| map_sql_state(store, &e))?;
        set_busy_timeout(&conn, Duration::from_millis(lock_timeout_ms.max(1)))
            .map_err(|e| map_sql_state(store, &e))?;
        Ok(conn)
    })
}

/// Check whether `table` exists in `sqlite_master` on a read-only export connection.
#[cfg(feature = "sqlite")]
pub(crate) fn table_exists(
    store: &'static str,
    conn: &Connection,
    table: &str,
) -> StateResult<bool> {
    let found: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
            rusqlite::params![table],
            |row| row.get(0),
        )
        .map_or_else(
            |e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                other => Err(map_sql_state(store, &other)),
            },
            |name| Ok(Some(name)),
        )?;
    Ok(found.is_some())
}

/// Refuse any unrecognized user table, view, trigger, index on an unknown table, or extra/missing
/// column on any recognized table in `sqlite_master` / `PRAGMA table_info` so `store-move --state`
/// never exports a subset of a SQLite database and then deletes the whole file containing
/// unverified user data.
#[cfg(feature = "sqlite")]
pub(crate) fn ensure_exact_schema(
    store: &'static str,
    conn: &Connection,
    expected_tables: &[(&str, &[&str])],
    allowed_views: &[&str],
) -> StateResult<()> {
    let table_names: Vec<&str> = expected_tables.iter().map(|(name, _)| *name).collect();
    let mut stmt = conn
        .prepare(
            "SELECT type, name, tbl_name FROM sqlite_master \
             WHERE name NOT GLOB 'sqlite_*'",
        )
        .map_err(|e| map_sql_state(store, &e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| map_sql_state(store, &e))?;
    let mut found_tables = std::collections::BTreeSet::<String>::new();
    for row in rows {
        let (obj_type, name, tbl_name) = row.map_err(|e| map_sql_state(store, &e))?;
        let known = match obj_type.as_str() {
            "table" => {
                if table_names.contains(&name.as_str()) {
                    found_tables.insert(name.clone());
                    true
                } else {
                    false
                }
            }
            "view" => allowed_views.contains(&name.as_str()),
            "index" => table_names.contains(&tbl_name.as_str()),
            _ => false,
        };
        if !known {
            return Err(StateError::Corrupt {
                store,
                message: format!(
                    "unexpected SQLite {obj_type} `{name}` (on `{tbl_name}`) in `{store}` database; refusing to export or delete unverified data"
                ),
            });
        }
    }
    for (table, expected_cols) in expected_tables {
        if !found_tables.contains(*table) {
            return Err(StateError::Corrupt {
                store,
                message: format!(
                    "missing expected SQLite table `{table}` in `{store}` database; refusing to export or delete unverified data"
                ),
            });
        }
        // Use `table_xinfo` (not `table_info`) so generated and hidden columns are included, and
        // reject any generated/hidden column (`hidden != 0`) even if it bears an expected name.
        let mut col_stmt = conn
            .prepare(&format!("PRAGMA table_xinfo(\"{table}\")"))
            .map_err(|e| map_sql_state(store, &e))?;
        let raw_cols: Vec<(String, i64)> = col_stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(6)?))
            })
            .map_err(|e| map_sql_state(store, &e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| map_sql_state(store, &e))?;
        for (col_name, hidden) in &raw_cols {
            if *hidden != 0 {
                return Err(StateError::Corrupt {
                    store,
                    message: format!(
                        "unexpected generated or hidden column `{col_name}` (hidden={hidden}) on SQLite table `{table}` in `{store}` database; refusing to export or delete unverified data"
                    ),
                });
            }
        }
        let actual_cols: Vec<String> = raw_cols.into_iter().map(|(n, _)| n).collect();
        let mut actual_sorted = actual_cols.clone();
        actual_sorted.sort();
        let mut expected_sorted: Vec<&str> = expected_cols.to_vec();
        expected_sorted.sort_unstable();
        if actual_sorted.len() != expected_sorted.len()
            || actual_sorted
                .iter()
                .zip(expected_sorted.iter())
                .any(|(a, b)| a != b)
        {
            return Err(StateError::Corrupt {
                store,
                message: format!(
                    "unexpected columns on SQLite table `{table}` in `{store}` database (found {:?}, expected {:?}); refusing to export or delete unverified data",
                    actual_cols, expected_cols
                ),
            });
        }
    }
    Ok(())
}

/// Verify exact column metadata (`(name, uppercase_type, notnull, is_pk)` with `hidden == 0`) for
/// a legacy SQLite table before authorizing an empty legacy export (Astra B6).
#[cfg(feature = "sqlite")]
pub(crate) fn ensure_exact_legacy_column_defs(
    store: &'static str,
    conn: &Connection,
    table: &str,
    expected: &[(&str, &str, bool, bool)],
) -> StateResult<()> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_xinfo(\"{table}\")"))
        .map_err(|e| map_sql_state(store, &e))?;
    let mut actual: Vec<(String, String, bool, bool)> = Vec::new();
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)? != 0,
                row.get::<_, i64>(5)? != 0,
                row.get::<_, i64>(6)?,
            ))
        })
        .map_err(|e| map_sql_state(store, &e))?;
    for row in rows {
        let (name, ty, notnull, pk, hidden) = row.map_err(|e| map_sql_state(store, &e))?;
        if hidden != 0 {
            return Err(StateError::Corrupt {
                store,
                message: format!(
                    "unexpected generated or hidden column `{name}` (hidden={hidden}) on legacy SQLite table `{table}` in `{store}` database; refusing to export or delete unverified data"
                ),
            });
        }
        actual.push((name, ty.to_ascii_uppercase(), notnull, pk));
    }
    actual.sort_by(|a, b| a.0.cmp(&b.0));
    let mut exp_sorted: Vec<(String, String, bool, bool)> = expected
        .iter()
        .map(|(n, ty, nn, pk)| ((*n).to_owned(), (*ty).to_ascii_uppercase(), *nn, *pk))
        .collect();
    exp_sorted.sort_by(|a, b| a.0.cmp(&b.0));
    if actual != exp_sorted {
        return Err(StateError::Corrupt {
            store,
            message: format!(
                "legacy SQLite table `{table}` in `{store}` database does not match expected column definitions; refusing empty export"
            ),
        });
    }
    Ok(())
}

/// Copy a SQLite shared store beside itself before migrating its schema (D214).
#[cfg(feature = "sqlite")]
pub(crate) fn copy_before_migration_sql(path: &Path, from: i64) -> rusqlite::Result<()> {
    let refused = |error: std::io::Error| rusqlite::Error::ToSqlConversionFailure(Box::new(error));
    let from = u32::try_from(from).map_err(|_| {
        refused(std::io::Error::other(format!(
            "copy before migrating {}: no schema version {from}",
            path.display()
        )))
    })?;
    crate::migration_copy::copy_before_migration(path, from)
        .map(drop)
        .map_err(|e| refused(std::io::Error::other(e.to_string())))
}

/// Constant-time comparison of two equal-length hex digests.
#[cfg(feature = "sqlite")]
pub(crate) fn same_digest(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}

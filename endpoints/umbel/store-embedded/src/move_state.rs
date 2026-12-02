//! Durable move state (freeze and retire marks, phase 6 section 6.3).
//!
//! A space records freeze and retire marks in both its SQLite `meta` tables (`store.sqlite3` and,
//! when provisioned, `memory.sqlite3`) and sibling files (`frozen.json` and `moved.json`) under
//! `space_dir`:
//! - `meta` gives strict transaction-level serializability for SQLite reads and writes, and keeps
//!   already-open pooled connections failing with `Retired` even after Unix unlinks the files.
//! - `frozen.json` and `moved.json` let `TantivyIndex`, an unprovisioned `SqliteMemoryStore`, and
//!   `Backend::open_space` observe freeze and retirement immediately without opening SQLite.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use umbel_store::{FreezeMark, RetiredMark, StoreError};

use crate::error::Fail;
use crate::files::{ensure_dir_private, restrict_mode};

/// Durable retired marker left in `space_dir` after a move (section 6.3).
pub(crate) const MOVED_FILE: &str = "moved.json";
/// Durable frozen marker kept in `space_dir` while a space is frozen for a move (section 6.3).
pub(crate) const FROZEN_FILE: &str = "frozen.json";
/// Advisory lock file: freeze, thaw, retire, its roll-forward and import hold it exclusively;
/// memory writes, index commits and opens, snapshot exports and an open's freeze-mark repair hold
/// it shared.
const MOVE_LOCK_FILE: &str = "move.lock";
/// Advisory lock file held shared by long-lived open handles that pin space files across calls
/// (`EmbeddedSpaceSnapshot`, uncommitted `CheckedWriterSession`), and acquired exclusively by
/// retirement before destroying keys or removing files so another process's open handle causes a
/// clean `Busy` rather than a partial retirement or Windows sharing violation.
const HANDLE_LOCK_FILE: &str = "handle.lock";

/// `meta` key holding the store's 128-bit random identifier in `store.sqlite3`.
pub(crate) const META_STORE_ID: &str = "store_id";
/// `meta` key holding the serialized [`FreezeMark`].
pub(crate) const META_MOVE_FROZEN: &str = "move_frozen";
/// `meta` key holding the serialized [`RetiredMark`].
pub(crate) const META_MOVE_RETIRED: &str = "move_retired";
/// `meta` key recording a multi-database archive import that has committed `store.sqlite3`
/// and not yet finished `memory.sqlite3` (and, when supplied, `memory.keys`).
pub(crate) const META_IMPORT_IN_PROGRESS: &str = "import_in_progress";

fn default_true() -> bool {
    true
}

/// Durable marker written inside `store.sqlite3`'s transaction before an archive import
/// commits, so a crash (`SIGKILL`) between commits or verification failure empties the space on
/// next open or import.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ImportInProgress {
    /// Whether this import staged or touched `memory.sqlite3` (documents-only imports leave any
    /// pre-existing empty `memory.sqlite3` and its `erasure_log` untouched on recovery).
    #[serde(default = "default_true")]
    pub(crate) touched_memory: bool,
    /// Whether `memory.sqlite3` already existed (empty) before the import started.
    pub(crate) memory_existed: bool,
    /// Whether `memory.sqlite3` already held the memory schema (`meta` table) before import.
    #[serde(default)]
    pub(crate) memory_initialized: bool,
    /// Maximum `erasure_log.seq` present in an initialized empty `memory.sqlite3` before import,
    /// so rollback deletes only outbox notices added by the failed import.
    #[serde(default)]
    pub(crate) pre_erasure_seq: i64,
    /// Whether this import is creating a new `memory.keys` file from supplied keys.
    #[serde(default)]
    pub(crate) created_keys: bool,
}

/// Path to `moved.json` under `space_dir`.
#[must_use]
pub(crate) fn moved_path(space_dir: &Path) -> PathBuf {
    space_dir.join(MOVED_FILE)
}

/// Path to `frozen.json` under `space_dir`.
#[must_use]
pub(crate) fn frozen_path(space_dir: &Path) -> PathBuf {
    space_dir.join(FROZEN_FILE)
}

/// Fill `bytes` with OS randomness (`getrandom` via `chacha20poly1305`).
pub(crate) fn fill_random(bytes: &mut [u8]) -> Result<(), StoreError> {
    chacha20poly1305::aead::common::getrandom::fill(bytes)
        .map_err(|e| StoreError::Io(format!("the operating system's random source: {e}")))
}

/// Generate a 128-bit lowercase hex identifier (32 hex chars).
pub(crate) fn random_hex_128() -> Result<String, StoreError> {
    let mut bits = [0_u8; 16];
    fill_random(&mut bits)?;
    Ok(bits.iter().map(|b| format!("{b:02x}")).collect())
}

/// fsync `dir` on Unix so renames and unlinks in it are durable.
pub(crate) fn sync_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        fs::File::open(dir)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Ok(())
    }
}

/// Atomically write `content` to `path` with mode `0600` (temp file + `sync_all` + rename +
/// `sync_dir`).
pub(crate) fn write_atomic_private(path: &Path, content: &[u8]) -> Result<(), StoreError> {
    // Errors name the file, not its path: they can reach a plugin through a store call.
    let shown = path
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let dir = path
        .parent()
        .ok_or_else(|| StoreError::Io(format!("{shown}: has no parent directory")))?;
    let io = |e: std::io::Error| StoreError::Io(format!("{shown}: {e}"));
    fs::create_dir_all(dir).map_err(io)?;
    let suffix = random_hex_128()?;
    let name = path
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let temp = dir.join(format!(".{name}.{}.{suffix}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options
        .open(&temp)
        .and_then(|mut file| file.write_all(content).and_then(|()| file.sync_all()))
        .and_then(|()| fs::rename(&temp, path))
        .and_then(|()| sync_dir(dir));
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(io(error));
    }
    Ok(())
}

/// Read `moved.json` if present.
pub(crate) fn read_moved_file(space_dir: &Path) -> Result<Option<RetiredMark>, StoreError> {
    let path = moved_path(space_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{MOVED_FILE}: {error}"))),
    };
    let mark: RetiredMark = serde_json::from_slice(&bytes)
        .map_err(|error| StoreError::Corrupt(format!("{MOVED_FILE}: {error}")))?;
    Ok(Some(mark))
}

/// Atomically write `moved.json`.
pub(crate) fn write_moved_file(space_dir: &Path, mark: &RetiredMark) -> Result<(), StoreError> {
    let mut bytes = serde_json::to_vec_pretty(mark)
        .map_err(|error| StoreError::Corrupt(format!("retired mark json: {error}")))?;
    bytes.push(b'\n');
    write_atomic_private(&moved_path(space_dir), &bytes)
}

/// Read `frozen.json` if present.
pub(crate) fn read_frozen_file(space_dir: &Path) -> Result<Option<FreezeMark>, StoreError> {
    let path = frozen_path(space_dir);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{FROZEN_FILE}: {error}"))),
    };
    let mark: FreezeMark = serde_json::from_slice(&bytes)
        .map_err(|error| StoreError::Corrupt(format!("{FROZEN_FILE}: {error}")))?;
    Ok(Some(mark))
}

/// Atomically write `frozen.json`.
pub(crate) fn write_frozen_file(space_dir: &Path, mark: &FreezeMark) -> Result<(), StoreError> {
    let mut bytes = serde_json::to_vec_pretty(mark)
        .map_err(|error| StoreError::Corrupt(format!("freeze mark json: {error}")))?;
    bytes.push(b'\n');
    write_atomic_private(&frozen_path(space_dir), &bytes)
}

/// Remove `frozen.json` if it exists.
pub(crate) fn remove_frozen_file(space_dir: &Path) -> Result<(), StoreError> {
    let path = frozen_path(space_dir);
    match fs::remove_file(&path) {
        Ok(()) => {
            let _ = sync_dir(space_dir);
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(format!("{FROZEN_FILE}: {error}"))),
    }
}

/// Read `meta.move_retired` from a SQLite connection.
pub(crate) fn read_meta_retired(conn: &Connection) -> Result<Option<RetiredMark>, Fail> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [META_MOVE_RETIRED],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(text) => {
            let mark: RetiredMark = serde_json::from_str(&text)
                .map_err(|error| StoreError::Corrupt(format!("meta move_retired: {error}")))?;
            Ok(Some(mark))
        }
        None => Ok(None),
    }
}

/// Read `meta.move_frozen` from a SQLite connection.
pub(crate) fn read_meta_frozen(conn: &Connection) -> Result<Option<FreezeMark>, Fail> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [META_MOVE_FROZEN],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(text) => {
            let mark: FreezeMark = serde_json::from_str(&text)
                .map_err(|error| StoreError::Corrupt(format!("meta move_frozen: {error}")))?;
            Ok(Some(mark))
        }
        None => Ok(None),
    }
}

/// Write `meta.move_retired` inside an open SQLite connection or transaction.
pub(crate) fn write_meta_retired(conn: &Connection, mark: &RetiredMark) -> Result<(), Fail> {
    let text = serde_json::to_string(mark)
        .map_err(|error| StoreError::Corrupt(format!("retired mark json: {error}")))?;
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![META_MOVE_RETIRED, text],
    )?;
    Ok(())
}

/// Write `meta.move_frozen` inside an open SQLite connection or transaction.
pub(crate) fn write_meta_frozen(conn: &Connection, mark: &FreezeMark) -> Result<(), Fail> {
    let text = serde_json::to_string(mark)
        .map_err(|error| StoreError::Corrupt(format!("freeze mark json: {error}")))?;
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![META_MOVE_FROZEN, text],
    )?;
    Ok(())
}

/// Delete `meta.move_frozen` inside an open SQLite connection or transaction.
pub(crate) fn delete_meta_frozen(conn: &Connection) -> Result<(), Fail> {
    conn.execute("DELETE FROM meta WHERE key = ?1", [META_MOVE_FROZEN])?;
    Ok(())
}

/// Read `meta.import_in_progress` from an open SQLite connection.
pub(crate) fn read_meta_import_in_progress(
    conn: &Connection,
) -> Result<Option<ImportInProgress>, Fail> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [META_IMPORT_IN_PROGRESS],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(text) => {
            let mark: ImportInProgress = serde_json::from_str(&text).map_err(|error| {
                StoreError::Corrupt(format!("meta import_in_progress: {error}"))
            })?;
            Ok(Some(mark))
        }
        None => Ok(None),
    }
}

/// Write `meta.import_in_progress` inside an open SQLite connection or transaction.
pub(crate) fn write_meta_import_in_progress(
    conn: &Connection,
    mark: &ImportInProgress,
) -> Result<(), Fail> {
    let text = serde_json::to_string(mark)
        .map_err(|error| StoreError::Corrupt(format!("import_in_progress json: {error}")))?;
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![META_IMPORT_IN_PROGRESS, text],
    )?;
    Ok(())
}

/// Delete `meta.import_in_progress` inside an open SQLite connection or transaction.
pub(crate) fn delete_meta_import_in_progress(conn: &Connection) -> Result<(), Fail> {
    conn.execute("DELETE FROM meta WHERE key = ?1", [META_IMPORT_IN_PROGRESS])?;
    Ok(())
}

/// Read `meta.store_id`, generating and persisting a 128-bit random hex id if absent.
pub(crate) fn ensure_store_id(conn: &Connection) -> Result<String, Fail> {
    if let Some(existing) = read_store_id(conn)? {
        return Ok(existing);
    }
    let id = random_hex_128()?;
    conn.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES (?1, ?2)",
        params![META_STORE_ID, id],
    )?;
    read_store_id(conn)?
        .ok_or_else(|| StoreError::Corrupt("store_id could not be stored".to_owned()).into())
}

/// Read `meta.store_id` without modifying the database.
pub(crate) fn read_store_id(conn: &Connection) -> Result<Option<String>, Fail> {
    Ok(conn
        .query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [META_STORE_ID],
            |row| row.get(0),
        )
        .optional()?)
}

/// Held advisory lock on `<space_dir>/move.lock`; releasing drops the lock.
pub(crate) struct SpaceMoveLock {
    _file: File,
}

/// Held advisory lock on `<space_dir>/handle.lock`; releasing drops the lock.
pub(crate) struct SpaceHandleLock {
    _file: File,
}

fn open_lock_file(space_dir: &Path, name: &str) -> Result<File, StoreError> {
    let io = |e: std::io::Error| StoreError::Io(format!("{name}: {e}"));
    ensure_dir_private(space_dir).map_err(io)?;
    let path = space_dir.join(name);
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(&path).map_err(io)?;
    let _ = restrict_mode(&path, 0o600);
    Ok(file)
}

/// Take `<space_dir>/<name>` within `timeout`, polling, and answer `Busy` past it, as every other
/// lock wait of the store does.
fn lock_file_within(
    space_dir: &Path,
    name: &str,
    timeout: Duration,
    exclusive: bool,
) -> Result<File, StoreError> {
    let file = open_lock_file(space_dir, name)?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let taken = if exclusive {
            file.try_lock()
        } else {
            file.try_lock_shared()
        };
        match taken {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return Err(StoreError::Busy);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(fs::TryLockError::Error(error)) => {
                return Err(StoreError::Io(format!("{name}: {error}")));
            }
        }
    }
}

/// Acquire an exclusive advisory lock on `<space_dir>/move.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_space_exclusive(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceMoveLock, StoreError> {
    Ok(SpaceMoveLock {
        _file: lock_file_within(space_dir, MOVE_LOCK_FILE, timeout, true)?,
    })
}

/// Acquire a shared advisory lock on `<space_dir>/move.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_space_shared(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceMoveLock, StoreError> {
    Ok(SpaceMoveLock {
        _file: lock_file_within(space_dir, MOVE_LOCK_FILE, timeout, false)?,
    })
}

/// Acquire a shared advisory lock on `<space_dir>/handle.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_handle_shared(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceHandleLock, StoreError> {
    Ok(SpaceHandleLock {
        _file: lock_file_within(space_dir, HANDLE_LOCK_FILE, timeout, false)?,
    })
}

/// Acquire an exclusive advisory lock on `<space_dir>/handle.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_handle_exclusive(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceHandleLock, StoreError> {
    Ok(SpaceHandleLock {
        _file: lock_file_within(space_dir, HANDLE_LOCK_FILE, timeout, true)?,
    })
}

/// Open `store.sqlite3` read-only to read its `meta` marks, or `None` when it does not exist.
/// Any failure to open or read it fails closed.
fn read_store_marks<T>(
    space_dir: &Path,
    read: impl FnOnce(&Connection) -> Result<T, Fail>,
) -> Result<Option<T>, StoreError> {
    let db = space_dir.join(crate::STORE_DIR).join(crate::DATABASE_FILE);
    if !db.is_file() {
        return Ok(None);
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(&db, flags).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    conn.busy_timeout(Duration::from_millis(250))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if !has_meta {
        return Ok(None);
    }
    read(&conn).map(Some).map_err(StoreError::from)
}

/// Check `moved.json` alone; returns `StoreError::Retired { to }` when retired.
pub(crate) fn check_not_retired_dir(space_dir: &Path) -> Result<(), StoreError> {
    if let Some(mark) = read_moved_file(space_dir)? {
        return Err(StoreError::Retired {
            to: Some(mark.target_backend),
        });
    }
    Ok(())
}

/// Check both `moved.json` and `store.sqlite3`'s `meta.move_retired`, the retirement's durable
/// decision, which retire writes before anything else. Writers outside `store.sqlite3` and
/// administrative reads use it; a failure to read the decision fails closed.
pub(crate) fn check_not_retired_space(space_dir: &Path) -> Result<(), StoreError> {
    check_not_retired_dir(space_dir)?;
    if let Some(Some(mark)) = read_store_marks(space_dir, read_meta_retired)? {
        return Err(StoreError::Retired {
            to: Some(mark.target_backend),
        });
    }
    Ok(())
}

/// Check `moved.json` and `frozen.json`; returns `Retired` or `Frozen`.
pub(crate) fn check_writable_dir(space_dir: &Path) -> Result<(), StoreError> {
    check_not_retired_dir(space_dir)?;
    if frozen_path(space_dir).exists() {
        return Err(StoreError::Frozen);
    }
    Ok(())
}

/// Check both `moved.json`/`frozen.json` and `store.sqlite3`'s `meta` marks (retired, frozen, or
/// import in progress) for writers outside SQLite (Tantivy, memory provisioning).
pub(crate) fn check_writable_space(space_dir: &Path) -> Result<(), StoreError> {
    check_not_retired_dir(space_dir)?;
    if frozen_path(space_dir).exists() {
        return Err(StoreError::Frozen);
    }
    let marks = read_store_marks(space_dir, |conn| {
        Ok((
            read_meta_retired(conn)?,
            read_meta_frozen(conn)?,
            read_meta_import_in_progress(conn)?,
        ))
    })?;
    match marks {
        Some((Some(mark), _, _)) => Err(StoreError::Retired {
            to: Some(mark.target_backend),
        }),
        Some((None, Some(_), _)) => Err(StoreError::Frozen),
        Some((None, None, Some(_))) => Err(StoreError::Busy),
        _ => Ok(()),
    }
}

/// Whether `space_dir` is frozen (failing with `Retired` if retired).
pub(crate) fn is_frozen_dir(space_dir: &Path) -> Result<bool, StoreError> {
    check_not_retired_dir(space_dir)?;
    Ok(frozen_path(space_dir).exists())
}

/// Check `moved.json`, `meta.move_retired`, and `meta.import_in_progress` on an open SQLite
/// connection so neither readers nor snapshots can observe half-imported state across a split
/// document/memory commit.
pub(crate) fn check_not_retired(conn: &Connection, space_dir: &Path) -> Result<(), Fail> {
    check_not_retired_dir(space_dir)?;
    if let Some(mark) = read_meta_retired(conn)? {
        return Err(StoreError::Retired {
            to: Some(mark.target_backend),
        }
        .into());
    }
    if read_meta_import_in_progress(conn)?.is_some() {
        return Err(StoreError::Busy.into());
    }
    Ok(())
}

/// Check retirement, freeze, and import-in-progress marks across both `space_dir` and an open
/// SQLite connection.
pub(crate) fn check_writable(conn: &Connection, space_dir: &Path) -> Result<(), Fail> {
    check_not_retired(conn, space_dir)?;
    if frozen_path(space_dir).exists() || read_meta_frozen(conn)?.is_some() {
        return Err(StoreError::Frozen.into());
    }
    if read_meta_import_in_progress(conn)?.is_some() {
        return Err(StoreError::Busy.into());
    }
    Ok(())
}

/// Align `frozen.json` and `memory.sqlite3`'s `meta.move_frozen` with `store.sqlite3`'s
/// `meta.move_frozen` (the single durable decision), recovering from a crash mid freeze or thaw.
///
/// It runs only while it holds `move.lock` shared, so it never reads a decision that a freeze or
/// thaw is changing. When one of those holds the lock, it leaves the marks to it.
pub(crate) fn sync_freeze_marker(conn: &Connection, space_dir: &Path) -> Result<(), Fail> {
    let Ok(_move_lock) = lock_space_shared(space_dir, Duration::ZERO) else {
        return Ok(());
    };
    let mem_path = space_dir.join(crate::STORE_DIR).join(crate::MEMORY_FILE);
    match read_meta_frozen(conn)? {
        Some(mark) => {
            if !frozen_path(space_dir).exists() {
                write_frozen_file(space_dir, &mark)?;
            }
            if mem_path.is_file() {
                sync_memory_frozen(&mem_path, Some(&mark))?;
            }
        }
        None => {
            if frozen_path(space_dir).exists() {
                remove_frozen_file(space_dir)?;
            }
            if mem_path.is_file() {
                sync_memory_frozen(&mem_path, None)?;
            }
        }
    }
    Ok(())
}

fn sync_memory_frozen(mem_path: &Path, mark: Option<&FreezeMark>) -> Result<(), Fail> {
    let mut conn = Connection::open(mem_path)?;
    conn.busy_timeout(Duration::from_millis(500))?;
    let has_meta: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |row| row.get(0),
    )?;
    // Only a mark that disagrees is written, so an open that finds them aligned writes nothing;
    // the write reads again inside its own `IMMEDIATE` transaction.
    if !has_meta || read_meta_frozen(&conn)?.as_ref() == mark {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if read_meta_frozen(&tx)?.as_ref() != mark {
        match mark {
            Some(mark) => write_meta_frozen(&tx, mark)?,
            None => delete_meta_frozen(&tx)?,
        }
    }
    tx.commit()?;
    Ok(())
}

/// An open same-process handle holding OS file descriptors or memory mappings under a space
/// directory (such as a [`crate::TantivyIndex`] or an [`crate::archive::EmbeddedSpaceSnapshot`])
/// that must release its handles before retirement removes the space's files on Windows.
pub(crate) trait CloseHandle: Send + Sync {
    fn close_handles(&self);
}

struct RegisteredHandle {
    handle: Weak<dyn CloseHandle>,
    holds_handle_lock: bool,
}

type SpaceHandleMap = HashMap<PathBuf, Vec<RegisteredHandle>>;

static SPACE_HANDLES: OnceLock<Mutex<SpaceHandleMap>> = OnceLock::new();

fn space_handle_key(space_dir: &Path) -> PathBuf {
    fs::canonicalize(space_dir).unwrap_or_else(|_| space_dir.to_path_buf())
}

/// Register a same-process handle under `space_dir` so retirement can close its OS handles before
/// deleting files in `store/` and `index/`. Set `holds_handle_lock` when the handle holds a shared
/// lock on `<space_dir>/handle.lock` (`EmbeddedSpaceSnapshot`, `CheckedWriterSession`).
pub(crate) fn register_space_handle(
    space_dir: &Path,
    handle: Weak<dyn CloseHandle>,
    holds_handle_lock: bool,
) {
    let key = space_handle_key(space_dir);
    let map = SPACE_HANDLES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        // Prune dead handles across all spaces so long-lived hosts do not accumulate stale keys
        // for spaces that were dropped without retiring.
        guard.retain(|_, list| {
            list.retain(|entry| entry.handle.strong_count() > 0);
            !list.is_empty()
        });
        guard.entry(key).or_default().push(RegisteredHandle {
            handle,
            holds_handle_lock,
        });
    }
}

/// Whether this process currently holds any live handle that owns a shared `handle.lock` under
/// `space_dir`.
pub(crate) fn has_live_handle_locks(space_dir: &Path) -> bool {
    let key = space_handle_key(space_dir);
    let map = SPACE_HANDLES.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut guard) = map.lock() else {
        return false;
    };
    let Some(list) = guard.get_mut(&key) else {
        return false;
    };
    list.retain(|entry| entry.handle.strong_count() > 0);
    if list.is_empty() {
        guard.remove(&key);
        return false;
    }
    list.iter().any(|entry| entry.holds_handle_lock)
}

/// Release every registered same-process handle for `space_dir`.
pub(crate) fn close_space_handles(space_dir: &Path) {
    let key = space_handle_key(space_dir);
    let handles: Vec<Arc<dyn CloseHandle>> = {
        let map = SPACE_HANDLES.get_or_init(|| Mutex::new(HashMap::new()));
        let Ok(mut guard) = map.lock() else {
            return;
        };
        let Some(list) = guard.remove(&key) else {
            return;
        };
        list.into_iter()
            .filter_map(|entry| entry.handle.upgrade())
            .collect()
    };
    for handle in handles {
        handle.close_handles();
    }
}

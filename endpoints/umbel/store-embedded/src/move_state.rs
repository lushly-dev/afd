//! Durable embedded move and retirement state (phase 6 specification, section 6.3, D240).
//!
//! All embedded move-target (`copying`, `verified`, `switched`, `aborted`) and retirement
//! (`retiring`, `retired`) state lives in one authoritative atomic file,
//! `<space_dir>/move.json` (mode `0600`), written via temp-file + `sync_all` + atomic replace
//! (POSIX `rename` + `sync_all(dir)`; Windows direct `MoveFileExW` with
//! `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`) under exclusive `move.lock`.
//!
//! SQLite retains only `meta.store_id` (immutable per incarnation), `meta.import_in_progress`
//! (multi-database archive import recovery, step 6), and active-source `meta.move_frozen`
//! (mirrored in `frozen.json`). Any stray legacy `moved.json` file or SQLite `meta.move_retired`
//! / `meta.move_record` row fails closed with [`StoreError::Corrupt`].

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use umbel_store::{FreezeMark, RetiredMark, StoreError};

use crate::error::Fail;
use crate::files::{ensure_dir_private, restrict_mode};

/// Single authoritative embedded move and retirement state file (section 6.3, D240).
pub(crate) const MOVE_FILE: &str = "move.json";
/// Pre-D240 retired marker file; any surviving copy fails closed with [`StoreError::Corrupt`].
pub(crate) const LEGACY_MOVED_FILE: &str = "moved.json";
/// Durable frozen marker kept in `space_dir` while an active source is frozen for a move.
pub(crate) const FROZEN_FILE: &str = "frozen.json";
/// Advisory lock file: freeze, thaw, retire, roll-forward, prepare, CAS, and import hold it
/// exclusively; reads, writes, index ops, opens, exports, and backups hold it shared.
/// NEVER unlinked while `space_dir` exists.
pub(crate) const MOVE_LOCK_FILE: &str = "move.lock";
/// Advisory lock file held shared by long-lived open handles that pin space files across calls
/// (`EmbeddedSpaceSnapshot`, `CheckedWriterSession`, and on Windows a store's idle connections
/// until they lapse, `crate::idle`), and acquired exclusively by retirement,
/// roll-forward, and `prepare` Step 0 before unlinking files. NEVER unlinked while `space_dir`
/// exists.
pub(crate) const HANDLE_LOCK_FILE: &str = "handle.lock";

/// `meta` key holding the store's 128-bit random (or `mv:<moveId>:<rand>`) identifier.
pub(crate) const META_STORE_ID: &str = "store_id";
/// `meta` key holding the serialized [`FreezeMark`] on an active frozen source.
pub(crate) const META_MOVE_FROZEN: &str = "move_frozen";
/// `meta` key recording a multi-database archive import that has committed `store.sqlite3`
/// and not yet finished `memory.sqlite3` (and, when supplied, `memory.keys`).
pub(crate) const META_IMPORT_IN_PROGRESS: &str = "import_in_progress";
/// Legacy pre-D240 `meta` keys that must never appear in a D240 database (fail closed `Corrupt`).
pub(crate) const LEGACY_META_MOVE_RETIRED: &str = "move_retired";
pub(crate) const LEGACY_META_MOVE_RECORD: &str = "move_record";

/// Supported schema version of `move.json`.
pub(crate) const MOVE_FILE_VERSION: u32 = 1;

fn default_true() -> bool {
    true
}

fn is_false(v: &bool) -> bool {
    !*v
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

/// Lifecycle state recorded in `<space_dir>/move.json` (D240).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MoveFileState {
    /// Pre-switch move target receiving archive and keys.
    Copying,
    /// Pre-switch move target verified, awaiting configuration switch.
    Verified,
    /// Live served space that arrived via a move (`moveRecord.state` is `switched` or `retired`).
    Switched,
    /// Pre-retire aborted move target; rolls forward to `retiring` -> `retired`.
    Aborted,
    /// Step 1 durable retirement mark; steps 2–4 roll forward to `retired`.
    Retiring,
    /// Completed retirement (keys, databases, index, and `frozen.json` deleted).
    Retired,
}

impl MoveFileState {
    /// Whether this state is a pre-switch target state (`copying`, `verified`, `aborted`).
    #[must_use]
    pub(crate) const fn is_pre_switch(self) -> bool {
        matches!(self, Self::Copying | Self::Verified | Self::Aborted)
    }

    /// Whether this space itself is retiring or retired (`SPACE_MOVED`).
    #[must_use]
    pub(crate) const fn is_retiring_or_retired(self) -> bool {
        matches!(self, Self::Retiring | Self::Retired)
    }

    /// Whether this state is mid-transition (must not be captured by a physical `workspace-backup`).
    #[must_use]
    pub(crate) const fn is_transitioning(self) -> bool {
        matches!(
            self,
            Self::Copying | Self::Verified | Self::Aborted | Self::Retiring
        )
    }
}

/// Authoritative on-disk `<space_dir>/move.json` record (D240).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MoveFile {
    /// Format version (must be [`MOVE_FILE_VERSION`]).
    pub(crate) version: u32,
    /// Authoritative space lifecycle state.
    pub(crate) state: MoveFileState,
    /// Move identifier (`mv-…`).
    pub(crate) move_id: String,
    /// Bound `store.sqlite3` `meta.store_id` (required for target states; recorded at retire step 1
    /// if `store.sqlite3` was provisioned).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) store_id: Option<String>,
    /// Bound `memory.sqlite3` `meta.store_id` (plain D238 bookkeeping stamped during target memory
    /// import and captured at retire step 1 if `memory.sqlite3` was provisioned).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) memory_store_id: Option<String>,
    /// Target backend name (required for `retiring` and `retired`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) target_backend: Option<String>,
    /// RFC 3339 retirement timestamp (required for `retiring` and `retired`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) retired_at: Option<String>,
    /// Whether a `retiring`/`retired` tombstone represents an aborted move target.
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) aborted: bool,
    /// Signed `store-move.v1` JSON record (required for every target state and every `store-move`
    /// source or abort retirement; omitted only for standalone `StoreAdmin::retire`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) move_record: Option<String>,
}

impl MoveFile {
    /// Validate structural invariants of `self` (before writing or after reading from disk).
    pub(crate) fn validate(&self) -> Result<(), StoreError> {
        if self.version != MOVE_FILE_VERSION {
            return Err(StoreError::Corrupt(format!(
                "{MOVE_FILE}: unsupported version {}",
                self.version
            )));
        }
        if self.move_id.trim().is_empty() {
            return Err(StoreError::Corrupt(format!(
                "{MOVE_FILE}: moveId must not be empty"
            )));
        }
        match self.state {
            MoveFileState::Copying
            | MoveFileState::Verified
            | MoveFileState::Switched
            | MoveFileState::Aborted => {
                if self.aborted {
                    return Err(StoreError::Corrupt(format!(
                        "{MOVE_FILE}: aborted flag is only valid in retiring/retired states"
                    )));
                }
                let sid = self.store_id.as_deref().ok_or_else(|| {
                    StoreError::Corrupt(format!("{MOVE_FILE}: target state missing storeId"))
                })?;
                if !sid.starts_with(&format!("mv:{}:", self.move_id)) {
                    return Err(StoreError::Corrupt(format!(
                        "{MOVE_FILE}: target storeId does not match moveId"
                    )));
                }
                if self.move_record.is_none() {
                    return Err(StoreError::Corrupt(format!(
                        "{MOVE_FILE}: target state missing signed moveRecord"
                    )));
                }
            }
            MoveFileState::Retiring | MoveFileState::Retired => {
                let target = self.target_backend.as_deref().unwrap_or("");
                let retired_at = self.retired_at.as_deref().unwrap_or("");
                if target.trim().is_empty() || retired_at.trim().is_empty() {
                    return Err(StoreError::Corrupt(format!(
                        "{MOVE_FILE}: retiring/retired state missing targetBackend or retiredAt"
                    )));
                }
                if self.aborted && self.move_record.is_none() {
                    return Err(StoreError::Corrupt(format!(
                        "{MOVE_FILE}: aborted retirement missing signed moveRecord"
                    )));
                }
            }
        }
        Ok(())
    }

    /// Build a [`RetiredMark`] view when `self.state` is `Retiring` or `Retired`.
    #[must_use]
    pub(crate) fn retired_mark(&self) -> Option<RetiredMark> {
        match self.state {
            MoveFileState::Retiring | MoveFileState::Retired => Some(RetiredMark {
                move_id: self.move_id.clone(),
                target_backend: self.target_backend.clone().unwrap_or_default(),
                retired_at: self.retired_at.clone().unwrap_or_default(),
                completed: self.state == MoveFileState::Retired,
            }),
            _ => None,
        }
    }
}

/// Path to `move.json` under `space_dir`.
#[must_use]
pub(crate) fn move_path(space_dir: &Path) -> PathBuf {
    space_dir.join(MOVE_FILE)
}

/// Path to legacy `moved.json` under `space_dir`.
#[must_use]
pub(crate) fn legacy_moved_path(space_dir: &Path) -> PathBuf {
    space_dir.join(LEGACY_MOVED_FILE)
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

/// Durably sync `dir` on Unix (`fsync` / macOS `F_FULLFSYNC` via `File::sync_all`) so renames and
/// unlinks in it survive power loss.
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

#[cfg(test)]
static DURABILITY_BARRIER_CALLS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

#[cfg(test)]
pub(crate) fn durability_barrier_calls() -> u64 {
    DURABILITY_BARRIER_CALLS.load(std::sync::atomic::Ordering::SeqCst)
}

static DURABLE_SWITCHED_MOVES: OnceLock<Mutex<HashSet<(PathBuf, String, String)>>> =
    OnceLock::new();

#[cfg(test)]
pub(crate) fn clear_durable_switched_cache_for_test() {
    if let Some(cache) = DURABLE_SWITCHED_MOVES.get()
        && let Ok(mut guard) = cache.lock()
    {
        guard.clear();
    }
}

/// Establish the D240 post-rename observer durability barrier once per `(space_dir, move_id,
/// store_id)` per process when any open or retained handle observes `move.json` in `Switched`
/// state under `move.lock` (R8 #2), avoiding redundant directory syncs on hot-path reads while
/// guaranteeing no handle — even across a later re-use of `move_id` with a fresh `store_id` — can
/// serve an unflushed switch transition.
pub(crate) fn ensure_switched_move_durable_cached(
    space_dir: &Path,
    move_id: &str,
    store_id: &str,
) -> Result<(), StoreError> {
    let key = (
        space_handle_key(space_dir),
        move_id.to_owned(),
        store_id.to_owned(),
    );
    let cache = DURABLE_SWITCHED_MOVES.get_or_init(|| Mutex::new(HashSet::new()));
    if let Ok(guard) = cache.lock()
        && guard.contains(&key)
    {
        return Ok(());
    }
    ensure_move_file_durable(space_dir)?;
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 1024 {
            guard.clear();
        }
        guard.insert(key);
    }
    Ok(())
}

/// Post-rename observer durability barrier (D240): establish durability of `move.json` under
/// `move.lock` before acting on an observed transition with any irreversible step (serving a
/// `switched` space on open, retiring a peer, destroying keys during roll-forward, thawing a
/// source, completing a prepare/retirement retry, or superseding a `retired` tombstone).
pub(crate) fn ensure_move_file_durable(space_dir: &Path) -> Result<(), StoreError> {
    #[cfg(test)]
    DURABILITY_BARRIER_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    #[cfg(unix)]
    {
        sync_dir(space_dir).map_err(|e| StoreError::Io(format!("{MOVE_FILE} dir sync: {e}")))
    }
    #[cfg(windows)]
    {
        let path = move_path(space_dir);
        match umbel_windows::atomic::flush_file_metadata(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(StoreError::Io(format!("{MOVE_FILE} flush: {e}"))),
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = space_dir;
        Ok(())
    }
}

#[cfg(windows)]
fn is_transient_windows_replace_error(error: &std::io::Error) -> bool {
    // ERROR_ACCESS_DENIED (5) or ERROR_SHARING_VIOLATION (32) from antivirus / indexers.
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// `crash_points` arms `move-file-after-rename-before-sync`, as the caller's flag arms
/// `move-file-before-rename`: only `move.json`'s writer sets it.
fn atomic_replace(
    temp: &Path,
    dest: &Path,
    dir: &Path,
    timeout: Duration,
    crash_points: bool,
) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let _ = timeout;
        fs::rename(temp, dest)?;
        if crash_points {
            crate::memory::points::crash("move-file-after-rename-before-sync");
        }
        sync_dir(dir)
    }
    #[cfg(windows)]
    {
        let _ = dir;
        let deadline = std::time::Instant::now() + timeout;
        let mut delay_ms = 5_u64;
        loop {
            match umbel_windows::atomic::replace_file_write_through(temp, dest) {
                Ok(()) => {
                    // The write-through replace is the sync here; a crash just after it is the
                    // Windows form of the Unix crash between rename and directory sync.
                    if crash_points {
                        crate::memory::points::crash("move-file-after-rename-before-sync");
                    }
                    return Ok(());
                }
                Err(error) if is_transient_windows_replace_error(&error) => {
                    if std::time::Instant::now() >= deadline {
                        return Err(error);
                    }
                    std::thread::sleep(Duration::from_millis(delay_ms));
                    delay_ms = (delay_ms * 2).min(25);
                }
                Err(error) => return Err(error),
            }
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (timeout, crash_points);
        fs::rename(temp, dest)?;
        sync_dir(dir)
    }
}

/// Atomically write `content` to `path` with mode `0600` (temp file + `sync_all` + durable
/// platform replace).
pub(crate) fn write_atomic_private_with_timeout(
    path: &Path,
    content: &[u8],
    timeout: Duration,
    enable_move_crash_points: bool,
) -> Result<(), StoreError> {
    let shown = path
        .file_name()
        .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let dir = path
        .parent()
        .ok_or_else(|| StoreError::Io(format!("{shown}: has no parent directory")))?;
    let io = |e: std::io::Error| StoreError::Io(format!("{shown}: {e}"));
    ensure_dir_private(dir).map_err(io)?;
    let suffix = random_hex_128()?;
    let temp = dir.join(format!(".{shown}.{}.{suffix}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options
        .open(&temp)
        .and_then(|mut file| file.write_all(content).and_then(|()| file.sync_all()));
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(io(error));
    }
    if enable_move_crash_points {
        crate::memory::points::crash("move-file-before-rename");
    }
    if let Err(error) = atomic_replace(&temp, path, dir, timeout, enable_move_crash_points) {
        let _ = fs::remove_file(&temp);
        return Err(io(error));
    }
    Ok(())
}

/// Atomically write `content` to `path` with mode `0600` using a default retry timeout.
pub(crate) fn write_atomic_private(path: &Path, content: &[u8]) -> Result<(), StoreError> {
    write_atomic_private_with_timeout(path, content, Duration::from_secs(5), false)
}

/// Remove any orphan `.move.json.*.tmp` files left by a prior crash before `rename`.
/// Caller must hold exclusive `move.lock`. Never touches `move.lock` or `handle.lock`.
pub(crate) fn cleanup_orphan_move_temps(space_dir: &Path) {
    let Ok(entries) = fs::read_dir(space_dir) else {
        return;
    };
    let mut removed_any = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(".move.json.")
            && name.ends_with(".tmp")
            && fs::remove_file(entry.path()).is_ok()
        {
            removed_any = true;
        }
    }
    if removed_any {
        let _ = sync_dir(space_dir);
    }
}

/// Refuse any stray pre-D240 `moved.json` file (fail closed with [`StoreError::Corrupt`]).
pub(crate) fn check_no_legacy_moved_file(space_dir: &Path) -> Result<(), StoreError> {
    let legacy = legacy_moved_path(space_dir);
    match fs::symlink_metadata(&legacy) {
        Ok(_) => Err(StoreError::Corrupt(format!(
            "legacy {LEGACY_MOVED_FILE} found; D240 uses {MOVE_FILE}"
        ))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(format!("{LEGACY_MOVED_FILE}: {error}"))),
    }
}

/// Read and structurally validate `<space_dir>/move.json`, returning `(MoveFile, raw_bytes)`.
///
/// Fails closed with [`StoreError::Corrupt`] if legacy `moved.json` exists, if `move.json` is a
/// symlink or non-regular file, or if JSON/schema validation fails.
pub(crate) fn read_move_file_with_bytes(
    space_dir: &Path,
) -> Result<Option<(MoveFile, Vec<u8>)>, StoreError> {
    check_no_legacy_moved_file(space_dir)?;
    let path = move_path(space_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{MOVE_FILE}: {error}"))),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(StoreError::Corrupt(format!(
            "{MOVE_FILE}: expected a regular file"
        )));
    }
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{MOVE_FILE}: {error}"))),
    };
    let rec: MoveFile = serde_json::from_slice(&bytes)
        .map_err(|error| StoreError::Corrupt(format!("{MOVE_FILE}: {error}")))?;
    rec.validate()?;
    Ok(Some((rec, bytes)))
}

/// Read and structurally validate `<space_dir>/move.json` if present.
pub(crate) fn read_move_file(space_dir: &Path) -> Result<Option<MoveFile>, StoreError> {
    Ok(read_move_file_with_bytes(space_dir)?.map(|(rec, _)| rec))
}

/// Low-level atomic write and durable flush of `<space_dir>/move.json`, then orphan temp sweep.
///
/// **ONLY [`crate::move_gate::commit_move_file_transition`] may call this function** (enforced by
/// `move_gate_tests::no_src_file_bypasses_move_gate`), so every `move.json` write crosses the D240
/// transition table and MAC authenticator. Caller MUST hold exclusive `move.lock`.
///
/// Note on POSIX durability errors: if `sync_dir` fails after `fs::rename`, the new state may
/// already be visible on disk; callers that observe an `Io` error must re-read `move.json` rather
/// than assuming the write did not take effect.
pub(crate) fn write_move_file_unchecked_from_gate(
    space_dir: &Path,
    record: &MoveFile,
    timeout: Duration,
) -> Result<(), StoreError> {
    record.validate()?;
    check_no_legacy_moved_file(space_dir)?;
    let mut bytes = serde_json::to_vec_pretty(record)
        .map_err(|error| StoreError::Corrupt(format!("{MOVE_FILE} json: {error}")))?;
    bytes.push(b'\n');
    write_atomic_private_with_timeout(&move_path(space_dir), &bytes, timeout, true)?;
    cleanup_orphan_move_temps(space_dir);
    Ok(())
}

/// Read `frozen.json` if present.
pub(crate) fn read_frozen_file(space_dir: &Path) -> Result<Option<FreezeMark>, StoreError> {
    let path = frozen_path(space_dir);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{FROZEN_FILE}: {error}"))),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return Err(StoreError::Corrupt(format!(
            "{FROZEN_FILE}: expected a regular file"
        )));
    }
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

/// Fail closed with [`StoreError::Corrupt`] if a SQLite `meta` table holds legacy pre-D240
/// `move_retired` or `move_record` rows.
pub(crate) fn check_no_legacy_meta_keys(conn: &Connection) -> Result<(), Fail> {
    let legacy: Option<String> = conn
        .query_row(
            "SELECT key FROM meta WHERE key IN (?1, ?2) LIMIT 1",
            params![LEGACY_META_MOVE_RETIRED, LEGACY_META_MOVE_RECORD],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(key) = legacy {
        return Err(StoreError::Corrupt(format!(
            "legacy SQLite meta.{key} found; D240 uses {MOVE_FILE}"
        ))
        .into());
    }
    Ok(())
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

/// Set `meta.store_id` explicitly inside an open SQLite transaction (used when binding a move
/// target store to its `move_id`).
pub(crate) fn write_store_id(conn: &Connection, store_id: &str) -> Result<(), Fail> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![META_STORE_ID, store_id],
    )?;
    Ok(())
}

/// Held advisory lock on `<space_dir>/move.lock`; releasing drops the lock.
pub(crate) struct SpaceMoveLock {
    file: File,
}

/// Held advisory lock on `<space_dir>/handle.lock`; releasing drops the lock.
pub(crate) struct SpaceHandleLock {
    file: File,
}

impl Drop for SpaceMoveLock {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs, as the state guards do (#4767, #4826).
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

impl Drop for SpaceHandleLock {
    /// Unlock before the file closes so a child forked from another thread cannot hold the flock
    /// until it execs, as the state guards do (#4767, #4826).
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Shared `move.lock` guard held across a D214 physical `workspace-backup` cut of an embedded
/// space (D240), guaranteeing that the SQLite backup snapshot and the copy of `move.json` /
/// `frozen.json` come from one consistent non-transitioning state.
pub struct SpaceBackupGuard {
    _lock: SpaceMoveLock,
    space_key: PathBuf,
}

impl SpaceBackupGuard {
    /// Whether this guard holds the `move.lock` of `space_dir`.
    pub(crate) fn covers(&self, space_dir: &Path) -> bool {
        self.space_key == space_handle_key(space_dir)
    }
}

/// Acquire a shared `move.lock` on `space_dir` for a physical `workspace-backup` cut and verify
/// that `move.json` is not in a transitioning state (`copying`, `verified`, `aborted`, `retiring`)
/// and no legacy `moved.json` exists (D240).
///
/// # Errors
/// [`StoreError::Busy`] if the lock times out or the space is currently mid-transition;
/// [`StoreError::Corrupt`] if `move.json` is invalid or legacy `moved.json` exists;
/// [`StoreError::Io`] on I/O failure.
pub fn lock_space_for_backup(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceBackupGuard, StoreError> {
    umbel_store::blocking::check()?;
    let lock = lock_space_shared(space_dir, timeout)?;
    if let Some(mf) = read_move_file(space_dir)?
        && mf.state.is_transitioning()
    {
        return Err(StoreError::Busy);
    }
    Ok(SpaceBackupGuard {
        _lock: lock,
        space_key: space_handle_key(space_dir),
    })
}

/// Exclusive `move.lock` guard held across D214 physical `store-restore` occupancy verification and
/// file placement so no concurrent move preparation can publish `move.json` beside newly placed
/// physical files (D240).
pub struct SpacePhysicalRestoreGuard {
    _lock: SpaceMoveLock,
}

/// Acquire an exclusive `move.lock` on `space_dir` for a D214 physical `store-restore` and verify
/// under that lock that neither `move.json` nor legacy `moved.json` exists (D240).
///
/// # Errors
/// [`StoreError::Conflict`] with `current: Some("move.json")` if `move.json` exists;
/// [`StoreError::Corrupt`] if legacy `moved.json` exists;
/// [`StoreError::Busy`] if the lock times out; [`StoreError::Io`] on I/O failure.
pub fn lock_space_for_physical_restore(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpacePhysicalRestoreGuard, StoreError> {
    umbel_store::blocking::check()?;
    let lock = lock_space_exclusive(space_dir, timeout)?;
    if fs::symlink_metadata(space_dir.join(MOVE_FILE)).is_ok() {
        return Err(StoreError::Conflict {
            current: Some("move.json".to_owned()),
        });
    }
    if fs::symlink_metadata(space_dir.join(LEGACY_MOVED_FILE)).is_ok() {
        return Err(StoreError::Corrupt(
            "legacy moved.json is not supported; use D240 move.json".to_owned(),
        ));
    }
    Ok(SpacePhysicalRestoreGuard { _lock: lock })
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
        file: lock_file_within(space_dir, MOVE_LOCK_FILE, timeout, true)?,
    })
}

/// Acquire a shared advisory lock on `<space_dir>/move.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_space_shared(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceMoveLock, StoreError> {
    Ok(SpaceMoveLock {
        file: lock_file_within(space_dir, MOVE_LOCK_FILE, timeout, false)?,
    })
}

/// Acquire a shared advisory lock on `<space_dir>/handle.lock`, or `Busy` after `timeout`.
pub(crate) fn lock_handle_shared(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceHandleLock, StoreError> {
    Ok(SpaceHandleLock {
        file: lock_file_within(space_dir, HANDLE_LOCK_FILE, timeout, false)?,
    })
}

/// Take a shared advisory lock on `<space_dir>/handle.lock` without waiting: `None` when another
/// handle holds it exclusively. An idle connection set's lease (`crate::idle`).
pub(crate) fn try_lock_handle_shared(
    space_dir: &Path,
) -> Result<Option<SpaceHandleLock>, StoreError> {
    let file = open_lock_file(space_dir, HANDLE_LOCK_FILE)?;
    match file.try_lock_shared() {
        Ok(()) => Ok(Some(SpaceHandleLock { file })),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(error)) => {
            Err(StoreError::Io(format!("{HANDLE_LOCK_FILE}: {error}")))
        }
    }
}

/// Acquire an exclusive advisory lock on `<space_dir>/handle.lock`, or `Busy` after `timeout`.
///
/// This process's idle connections under `space_dir` are closed first, so their leases do not
/// stand in the way; another process's lapse within [`crate::idle::IDLE_FOR`] (#4520).
pub(crate) fn lock_handle_exclusive(
    space_dir: &Path,
    timeout: Duration,
) -> Result<SpaceHandleLock, StoreError> {
    crate::idle::close_space(space_dir);
    Ok(SpaceHandleLock {
        file: lock_file_within(space_dir, HANDLE_LOCK_FILE, timeout, true)?,
    })
}

/// Acquire a shared lock on an already-existing `move.lock` without creating the file if absent.
pub(crate) fn lock_existing_move_lock_shared(
    space_dir: &Path,
    timeout: Duration,
) -> Result<Option<SpaceMoveLock>, StoreError> {
    let path = space_dir.join(MOVE_LOCK_FILE);
    let file = match OpenOptions::new().read(true).open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StoreError::Io(format!("{MOVE_LOCK_FILE}: {error}"))),
    };
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match file.try_lock_shared() {
            Ok(()) => return Ok(Some(SpaceMoveLock { file })),
            Err(fs::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return Err(StoreError::Busy);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(fs::TryLockError::Error(error)) => {
                return Err(StoreError::Io(format!("{MOVE_LOCK_FILE}: {error}")));
            }
        }
    }
}

/// Open `store/<db_file>` read-only (under caller's `move.lock` + `ConnectionLimit` turn) to read
/// its `meta` marks, or `None` when the file or `meta` table does not exist.
///
/// A lock wait lasts up to `timeout`, the caller's `store.lock_timeout_ms`: a writer's commit or
/// checkpoint on a loaded machine can hold a reader back past a fixed short wait (#4479).
pub(crate) fn read_db_meta_unlocked<T>(
    space_dir: &Path,
    db_file: &str,
    timeout: Duration,
    read: impl FnOnce(&Connection) -> Result<T, Fail>,
) -> Result<Option<T>, StoreError> {
    let db = space_dir.join(crate::STORE_DIR).join(db_file);
    if !crate::admin::is_file_checked(&db)? {
        return Ok(None);
    }
    // While the path names the file an idle connection holds open, the connection is to the file
    // at this path (`crate::idle`), and borrowing one saves opening one on every operation (#4520
    // on Windows, #4534 elsewhere).
    let read = match crate::idle::with_idle_connection(space_dir, db_file, timeout, |conn| {
        read_meta_on(conn, read)
    }) {
        Ok(answer) => return answer,
        Err(unrun) => unrun,
    };
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(&db, flags).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    crate::busy::set_busy_timeout(&conn, timeout).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    read(&conn)
}

/// `read` of `conn`'s `meta`, or `None` when it has no `meta` table.
fn read_meta_on<T>(
    conn: &Connection,
    read: impl FnOnce(&Connection) -> Result<T, Fail>,
) -> Result<Option<T>, StoreError> {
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
    check_no_legacy_meta_keys(conn).map_err(StoreError::from)?;
    read(conn).map(Some).map_err(StoreError::from)
}

/// Open-time space incarnation binding captured by `SqliteStore`, `SqliteMemoryStore`, and
/// `TantivyIndex` (D240).
///
/// - `move_id` is NEVER a wildcard: any change (`None -> Some`, `mv-1 -> mv-2`, `Some -> None`)
///   answers `StoreError::Retired { to: None }` (`SPACE_MOVED`).
/// - `store_db_id` and `memory_db_id` allow `None -> Some(id)` first-provision adoption ONLY while
///   `move_id` is unchanged; `Some(a) -> Some(b)` or `Some(a) -> None` (checked against the on-disk
///   path) answers `StoreError::Retired { to: None }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SpaceBinding {
    /// Initial identity capture succeeded.
    Bound {
        move_id: Option<String>,
        store_db_id: Option<String>,
        memory_db_id: Option<String>,
    },
    /// Acquiring a lock or reading SQLite timed out under contention; retryable.
    Busy,
    /// Reading the space identity failed; fail closed on read/write.
    ReadFailed(String),
}

/// Capture `(move_id, store_db_id, memory_db_id)` under caller's `move.lock` (shared or
/// exclusive) + optional `ConnectionLimit` turn. Set `probe_store_db` / `probe_memory_db` to
/// control which SQLite files are probed so unprovisioned memory opens never touch `store.sqlite3`.
pub(crate) fn read_space_binding_unlocked(
    space_dir: &Path,
    probe_store_db: bool,
    probe_memory_db: bool,
    timeout: Duration,
) -> SpaceBinding {
    let move_file = match read_move_file(space_dir) {
        Ok(mf) => mf,
        Err(StoreError::Busy) => return SpaceBinding::Busy,
        Err(err) => return SpaceBinding::ReadFailed(err.to_string()),
    };
    let move_id = move_file.as_ref().map(|mf| mf.move_id.clone());
    let store_db_id = if let Some(sid) = move_file.as_ref().and_then(|mf| mf.store_id.clone()) {
        Some(sid)
    } else if probe_store_db {
        match read_db_meta_unlocked(space_dir, crate::DATABASE_FILE, timeout, read_store_id) {
            Ok(id) => id.flatten(),
            Err(StoreError::Busy) => return SpaceBinding::Busy,
            Err(err) => return SpaceBinding::ReadFailed(err.to_string()),
        }
    } else {
        None
    };
    let memory_db_id = if probe_memory_db {
        match read_db_meta_unlocked(space_dir, crate::MEMORY_FILE, timeout, read_store_id) {
            Ok(id) => id.flatten(),
            Err(StoreError::Busy) => return SpaceBinding::Busy,
            Err(err) => return SpaceBinding::ReadFailed(err.to_string()),
        }
    } else {
        move_file.as_ref().and_then(|mf| mf.memory_store_id.clone())
    };
    SpaceBinding::Bound {
        move_id,
        store_db_id,
        memory_db_id,
    }
}

/// Align `frozen.json` and `memory.sqlite3`'s `meta.move_frozen` with `store.sqlite3`'s
/// `meta.move_frozen` (the active-source freeze decision), recovering from a crash mid freeze or
/// thaw. Runs only while holding `move.lock` shared so it never races a freeze or thaw.
pub(crate) fn sync_freeze_marker(conn: &Connection, space_dir: &Path) -> Result<(), Fail> {
    let Ok(_move_lock) = lock_space_shared(space_dir, Duration::ZERO) else {
        return Ok(());
    };
    // Never write or remove freeze files while `move.json` marks the space retiring/retired.
    if let Ok(Some(mf)) = read_move_file(space_dir)
        && mf.state.is_retiring_or_retired()
    {
        return Ok(());
    }
    let mem_path = space_dir.join(crate::STORE_DIR).join(crate::MEMORY_FILE);
    match read_meta_frozen(conn)? {
        Some(mark) => {
            if !crate::admin::symlink_exists_checked(&frozen_path(space_dir))? {
                write_frozen_file(space_dir, &mark)?;
            }
            if crate::admin::is_file_checked(&mem_path)? {
                sync_memory_frozen(&mem_path, Some(&mark))?;
            }
        }
        None => {
            if crate::admin::symlink_exists_checked(&frozen_path(space_dir))? {
                remove_frozen_file(space_dir)?;
            }
            if crate::admin::is_file_checked(&mem_path)? {
                sync_memory_frozen(&mem_path, None)?;
            }
        }
    }
    Ok(())
}

fn sync_memory_frozen(mem_path: &Path, mark: Option<&FreezeMark>) -> Result<(), Fail> {
    // Runs after `conn` closes: the sidecars this open created take the database's mark (#4070).
    let _sidecars = crate::memory::exclusion::SidecarsFollow::new(mem_path);
    let mut conn = crate::memory::pool::connect(mem_path, Duration::from_millis(500))?;
    let has_meta: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |row| row.get(0),
    )?;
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
    /// Whether this handle currently holds an active lock / live state (false after `abort()` /
    /// `commit()` / `close()` even while the outer wrapper remains in scope).
    fn is_active(&self) -> bool {
        true
    }
}

struct RegisteredHandle {
    handle: Weak<dyn CloseHandle>,
    holds_handle_lock: bool,
    is_writer: bool,
}

type SpaceHandleMap = HashMap<PathBuf, Vec<RegisteredHandle>>;

static SPACE_HANDLES: OnceLock<Mutex<SpaceHandleMap>> = OnceLock::new();

pub(crate) fn space_handle_key(space_dir: &Path) -> PathBuf {
    fs::canonicalize(space_dir).unwrap_or_else(|_| space_dir.to_path_buf())
}

/// Register a same-process reader/snapshot handle under `space_dir` so retirement can close its
/// OS handles before deleting files in `store/` and `index/`.
pub(crate) fn register_space_handle(
    space_dir: &Path,
    handle: Weak<dyn CloseHandle>,
    holds_handle_lock: bool,
) {
    register_space_handle_inner(space_dir, handle, holds_handle_lock, false);
}

/// Register a same-process live index writer handle holding staged mutations and a shared
/// `handle.lock` under `space_dir`.
pub(crate) fn register_space_writer_handle(space_dir: &Path, handle: Weak<dyn CloseHandle>) {
    register_space_handle_inner(space_dir, handle, true, true);
}

fn register_space_handle_inner(
    space_dir: &Path,
    handle: Weak<dyn CloseHandle>,
    holds_handle_lock: bool,
    is_writer: bool,
) {
    let key = space_handle_key(space_dir);
    let map = SPACE_HANDLES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        guard.retain(|_, list| {
            list.retain(|entry| entry.handle.strong_count() > 0);
            !list.is_empty()
        });
        guard.entry(key).or_default().push(RegisteredHandle {
            handle,
            holds_handle_lock,
            is_writer,
        });
    }
}

/// Whether this process currently holds any live handle that owns a shared `handle.lock` under
/// `space_dir`.
pub(crate) fn has_live_handle_locks(space_dir: &Path) -> bool {
    has_live_matching(space_dir, |entry| entry.holds_handle_lock)
}

/// Whether this process currently holds any live writer session with uncommitted staged mutations
/// pinning `handle.lock` under `space_dir`.
pub(crate) fn has_live_writer_locks(space_dir: &Path) -> bool {
    has_live_matching(space_dir, |entry| entry.is_writer)
}

fn has_live_matching(space_dir: &Path, pred: impl Fn(&RegisteredHandle) -> bool) -> bool {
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
    list.iter()
        .any(|entry| pred(entry) && entry.handle.upgrade().is_some_and(|h| h.is_active()))
}

/// Release every registered same-process handle for `space_dir`, and its idle connections.
pub(crate) fn close_space_handles(space_dir: &Path) {
    crate::idle::close_space(space_dir);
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

#[cfg(test)]
#[path = "move_state_lock_tests.rs"]
mod lock_tests;

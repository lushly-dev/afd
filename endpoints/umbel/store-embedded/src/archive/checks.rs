//! What an import checks across items before it writes, how it returns a target to empty
//! when its second database fails after the first committed, and how an open or next import
//! recovers a space left half-imported by a crash (`meta.import_in_progress`).

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use umbel_store::StoreError;
use umbel_store::archive::{CoveredMemoryKeys, KeyDescriptor, KeySupply};

use crate::error::Fail;
use crate::memory::keys::{self, ExportedKeyEntry, KeyfileExport};
use crate::move_state::{
    delete_meta_import_in_progress, lock_space_exclusive, read_meta_import_in_progress, sync_dir,
};
use crate::{
    DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, SqliteMemoryStore, SqliteStore, StoreOptions,
};

/// Refuse when a key file already beside the target belongs to another store than the archive's
/// memory keys name: the records could not be opened after they were written.
pub(super) fn check_key_file(
    keys_path: &Path,
    archive_store_id: Option<&str>,
    timeout: Duration,
) -> Result<(), StoreError> {
    if let Some(expected) = archive_store_id
        && keys_path.is_file()
        && keys::identity_of(keys_path, timeout)? != expected
    {
        return Err(StoreError::KeysMismatch);
    }
    Ok(())
}

/// Refuse an import whose live memory records would be written without their keys (#4539 review
/// row 26, D251): each key must be in the supplied `bundle`, else in the key file at `keys_path`,
/// live or destroyed (D83). A `wrapped` descriptor reaching this store is unresolved, since the
/// host rewrites every one it unwraps to `keyfile`; only a destroyed entry covers it.
///
/// # Errors
/// [`StoreError::KeysMissing`] for a `keyfile` record when there is no bundle or key file,
/// [`StoreError::KeyAbsent`] for a `keyfile` record without its entry, and
/// [`StoreError::EpochMissing`] for an unresolved `wrapped` record; the first record in id
/// order that fails decides.
pub(super) fn check_key_material(
    keys_path: &Path,
    bundle: Option<&KeyfileExport>,
    covered: &CoveredMemoryKeys,
    timeout: Duration,
) -> Result<(), StoreError> {
    if covered.is_empty() {
        return Ok(());
    }
    // Whether each id's entry is destroyed (`true`) or live (`false`); `None` when there is
    // neither a bundle nor a key file.
    let destroyed: Option<HashMap<String, bool>> = match bundle {
        Some(b) => Some(
            b.entries
                .iter()
                .map(|(id, e)| (id.clone(), matches!(e, ExportedKeyEntry::Destroyed { .. })))
                .collect(),
        ),
        None if keys_path.is_file() => Some(keys::entry_states(keys_path, timeout)?),
        None => None,
    };
    covered.require_key_material(|id, key| {
        let Some(destroyed) = &destroyed else {
            // No key source at all: a `keyfile` record lacks its whole key file, while an
            // unresolved `wrapped` record lacks its epoch whatever the key file holds.
            return match key {
                KeyDescriptor::Keyfile { .. } => Err(StoreError::KeysMissing),
                KeyDescriptor::Wrapped { .. } => Ok(KeySupply::Absent),
            };
        };
        Ok(match (destroyed.get(id), key) {
            (Some(&true), _) => KeySupply::Destroyed,
            (Some(&false), KeyDescriptor::Keyfile { .. }) => KeySupply::Live,
            _ => KeySupply::Absent,
        })
    })
}

/// Delete every non-meta row in `store.sqlite3`, reset `graph_applied`, and remove any
/// `meta.import_in_progress` marker in one transaction.
fn clear_store_conn(conn: &mut Connection) -> Result<(), Fail> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("PRAGMA defer_foreign_keys = ON")?;
    let tables: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table'
             AND name NOT IN ('meta', 'graph_applied') AND name NOT GLOB 'sqlite_*'",
        )?;
        stmt.query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?
    };
    for table in tables {
        tx.execute(&format!("DELETE FROM \"{table}\""), [])?;
    }
    tx.execute("UPDATE graph_applied SET rev = 0 WHERE id = 1", [])?;
    delete_meta_import_in_progress(&tx)?;
    tx.commit()?;
    Ok(())
}

/// Delete every row an import wrote to `store.sqlite3` and clear `meta.import_in_progress`
/// in one transaction.
pub(super) fn clear_store(sqlite: &SqliteStore) -> Result<(), StoreError> {
    sqlite.pool().with_raw(clear_store_conn)
}

/// Remove `meta.import_in_progress` once every database (and keyfile, if created) has finished.
pub(super) fn clear_import_mark(sqlite: &SqliteStore) -> Result<(), StoreError> {
    sqlite.pool().with_raw(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        delete_meta_import_in_progress(&tx)?;
        tx.commit()?;
        Ok::<_, Fail>(())
    })
}

/// Destroy live keys in and remove a `memory.keys` file that an interrupted import created.
pub(super) fn remove_keys_files(store_dir: &Path, timeout: Duration) -> Result<(), StoreError> {
    let keys_path = store_dir.join(KEYS_FILE);
    if keys_path.is_file() {
        keys::destroy_all_live(&keys_path, timeout).map_err(StoreError::from)?;
    }
    let mut failed = Vec::new();
    for suffix in ["", "-journal", "-wal", "-shm"] {
        let path = format!("{}{suffix}", keys_path.display());
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => failed.push(format!("{KEYS_FILE}{suffix}: {e}")),
        }
    }
    if let Ok(entries) = std::fs::read_dir(store_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(".memory-keys-")
                && name.ends_with(".tmp")
                && let Err(e) = std::fs::remove_file(entry.path())
                && e.kind() != std::io::ErrorKind::NotFound
            {
                failed.push(format!("{name}: {e}"));
            }
        }
    }
    let _ = sync_dir(store_dir);
    if failed.is_empty() {
        Ok(())
    } else {
        Err(StoreError::Io(format!(
            "removing created key file: {}",
            failed.join("; ")
        )))
    }
}

/// Remove a `memory.sqlite3` the import created, with its write-ahead log and shared memory.
/// A file already gone is fine; any other failure is named, after every file was tried.
pub(super) fn remove_memory_files(mem_path: &Path) -> Result<(), StoreError> {
    let mut failed = Vec::new();
    for suffix in ["", "-wal", "-shm"] {
        let path = format!("{}{suffix}", mem_path.display());
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => failed.push(format!("memory.sqlite3{suffix}: {e}")),
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err(StoreError::Io(format!(
            "removing what the import created: {}",
            failed.join("; ")
        )))
    }
}

/// Whether `conn` contains any user-defined SQLite object (literal `sqlite_` prefix excluded via
/// `GLOB`, because SQL `LIKE` treats `_` as a single-character wildcard).
pub(super) fn has_non_sqlite_objects(conn: &Connection) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*')",
        [],
        |r| r.get(0),
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))
}

fn table_exists(tx: &rusqlite::Transaction<'_>, name: &str) -> Result<bool, StoreError> {
    tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |r| r.get(0),
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))
}

/// Delete every row an import wrote to a `memory.sqlite3` that was there, and empty, before it.
///
/// Tolerates an unprovisioned file (no `meta` table) without failing on missing tables, rolls back
/// any `erasure_log` entries added past `pre_erasure_seq`, and drops derived FTS tables.
pub(super) fn clear_memory(
    mem_path: &Path,
    memory_initialized: bool,
    pre_erasure_seq: i64,
    timeout: Duration,
) -> Result<(), StoreError> {
    // Runs after `conn` closes: the sidecars this open created take the database's mark (#4070).
    let _sidecars = crate::memory::exclusion::SidecarsFollow::new(mem_path);
    let mut conn = crate::memory::pool::connect(mem_path, timeout).map_err(StoreError::from)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if !table_exists(&tx, "meta")? {
        // File was an unprovisioned placeholder and the pending schema rolled back before commit.
        return Ok(());
    }
    if !memory_initialized {
        // The file existed unprovisioned before import and schema committed before crash: drop
        // every user table and reset `user_version` back to 0 so it returns to its original
        // unprovisioned empty state and remains reusable on retry.
        let tables: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            stmt.query_map([], |r| r.get(0))
                .map_err(|e| StoreError::from(Fail::Sql(e)))?
                .collect::<Result<_, _>>()
                .map_err(|e| StoreError::from(Fail::Sql(e)))?
        };
        tx.execute_batch("PRAGMA defer_foreign_keys = ON")
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        for table in tables {
            tx.execute(&format!("DROP TABLE IF EXISTS \"{table}\""), [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
        tx.pragma_update(None, "user_version", 0_u32)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        return tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)));
    }
    for table in [
        "record_access",
        "observations",
        "pending_wrapped_versions",
        "pending_wrapped_records",
        "versions",
        "change_access",
        "change_actor",
        "changes",
        "tombstones",
        "capture_erasures",
        "idempotency",
        "records",
    ] {
        if table_exists(&tx, table)? {
            tx.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
    }
    if table_exists(&tx, "erasure_log")? {
        tx.execute("DELETE FROM erasure_log WHERE seq > ?1", [pre_erasure_seq])
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    // What a rebuild derived from the rows is derived again by the next one.
    tx.execute_batch("DROP TABLE IF EXISTS records_fts; DROP TABLE IF EXISTS record_derived;")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))
}

pub(crate) fn read_import_mark_readonly(
    store_db: &Path,
    timeout: Duration,
) -> Result<Option<crate::move_state::ImportInProgress>, StoreError> {
    if !store_db.is_file() {
        return Ok(None);
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(store_db, flags).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    crate::busy::set_busy_timeout(&conn, timeout).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if !has_meta {
        return Ok(None);
    }
    read_meta_import_in_progress(&conn).map_err(StoreError::from)
}

/// If `store.sqlite3` carries a crashed `meta.import_in_progress`, acquire `move.lock`
/// exclusively -> `ConnectionLimit` -> SQLite, authenticate via `move_gate`, and empty the space
/// so no partial restore survives. Returns `true` when recovery ran.
pub(crate) fn cleanup_interrupted_import(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    if !crate::admin::is_file_checked(&store_db)? {
        return Ok(false);
    }
    // Check under existing `move.lock` shared + `ConnectionLimit` without creating `move.lock`
    // when no import is in progress.
    let has_import_mark = {
        let _existing_lock = crate::move_state::lock_existing_move_lock_shared(space_dir, timeout)?;
        let _turn = crate::limit::enter(limit, timeout)?;
        crate::move_state::read_db_meta_unlocked(
            space_dir,
            DATABASE_FILE,
            timeout,
            crate::move_state::read_meta_import_in_progress,
        )?
        .flatten()
        .is_some()
    };
    if !has_import_mark {
        return Ok(false);
    }
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    let mut resolved_space = space.to_owned();
    // Re-check under the exclusive lock and refuse wiping a retired or unauthenticated
    // move-bound target.
    if crate::admin::is_file_checked(&store_db)? {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&store_db, flags)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        crate::busy::set_busy_timeout(&conn, timeout)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let has_meta: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_meta {
            if resolved_space.is_empty() {
                resolved_space = rusqlite::OptionalExtension::optional(conn.query_row(
                    "SELECT value FROM meta WHERE key = 'space'",
                    [],
                    |r| r.get(0),
                ))
                .map_err(|e| StoreError::from(Fail::Sql(e)))?
                .unwrap_or_default();
            }
            let ctx = crate::move_gate::GateContext::new(
                space_dir,
                &resolved_space,
                timeout,
                limit,
                verifier,
            )
            .with_store_conn(&conn);
            let observed = crate::move_gate::observe_unlocked(&ctx)?;
            if let crate::move_gate::MoveState::Retired { mark, .. } = observed {
                return Err(StoreError::Retired {
                    to: Some(mark.target_backend),
                });
            }
        }
    }
    cleanup_interrupted_import_locked(space_dir, &resolved_space, options, None, None, verifier)
}

/// Caller already holds `move.lock` exclusively. Checks `meta.import_in_progress` and, if set,
/// removes or clears `memory.keys`, `memory.sqlite3`, any stamped `move.json.memoryStoreId` (when
/// `memory.sqlite3` was newly created by the crashed import, R7 #9), and `store.sqlite3`, deleting
/// `meta.import_in_progress` last so recovery itself is crash-safe.
pub(crate) fn cleanup_interrupted_import_locked(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    sqlite: Option<&SqliteStore>,
    memory: Option<&SqliteMemoryStore>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    let store_db = store_dir.join(DATABASE_FILE);
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let Some(mark) = read_import_mark_readonly(&store_db, timeout)? else {
        return Ok(false);
    };
    if let Some(mem) = memory {
        mem.reset_cached_locked()?;
    }
    // This process's idle connections to the files about to be removed (`crate::idle`).
    crate::idle::close_space(space_dir);
    if mark.created_keys {
        remove_keys_files(&store_dir, timeout)?;
    }
    if mark.touched_memory {
        let mem_path = store_dir.join(MEMORY_FILE);
        if mark.memory_existed {
            if mem_path.is_file() {
                clear_memory(
                    &mem_path,
                    mark.memory_initialized,
                    mark.pre_erasure_seq,
                    timeout,
                )?;
            }
        } else {
            remove_memory_files(&mem_path)?;
        }
        // R7 #9 + R8 #4: reconcile `move.json.memoryStoreId` with the surviving `memory.sqlite3`
        // (`None` if removed OR reset to a schema-less placeholder; pre-existing ID if preserved)
        // BEFORE deleting `meta.import_in_progress`, so digest-verified retries never trip on a
        // stale stamp.
        crate::move_gate::sync_copying_memory_store_id(space_dir, space, verifier, timeout)?;
    }
    match sqlite {
        Some(store) => clear_store(store)?,
        None => {
            let mut conn = Connection::open_with_flags(
                &store_db,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            crate::busy::set_busy_timeout(&conn, timeout)
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            clear_store_conn(&mut conn).map_err(StoreError::from)?;
        }
    }
    if let Some(mem) = memory {
        mem.reset_cached_locked()?;
    }
    Ok(true)
}

/// Recover a crashed `meta.import_in_progress` before `workspace-backup` acquires shared
/// `move.lock` without ever rolling forward a transitioning `move.json` (`copying`, `verified`,
/// `aborted`, `retiring`) (D240).
///
/// # Errors
/// [`StoreError::Busy`] if `move.json` is transitioning or the lock times out;
/// [`StoreError::Corrupt`] / [`StoreError::Io`] on damaged state or I/O failure.
pub fn recover_import_only_for_backup(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    let needs_cleanup = {
        let _existing_lock = crate::move_state::lock_existing_move_lock_shared(space_dir, timeout)?;
        let _turn = crate::limit::enter(limit, timeout)?;
        crate::move_gate::refuse_if_transitioning_move_file(space_dir)?;
        if !crate::admin::is_file_checked(&store_db)? {
            return Ok(());
        }
        crate::move_state::read_db_meta_unlocked(
            space_dir,
            DATABASE_FILE,
            timeout,
            read_meta_import_in_progress,
        )?
        .flatten()
        .is_some()
    };
    if !needs_cleanup {
        return Ok(());
    }
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    crate::move_gate::refuse_if_transitioning_move_file(space_dir)?;
    let _ = cleanup_interrupted_import_locked(space_dir, space, options, None, None, verifier)?;
    Ok(())
}

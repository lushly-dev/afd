//! Consistent space snapshots, archive v1 `export` / `import`, and section 6.1 digests
//! (`archive_digest` and `content_digest`) for `umbel-store-embedded`.
//!
//! `export.rs` writes a snapshot's items, `import.rs` reads them into an empty space, and
//! `time.rs` parses the archive's timestamps.

pub(crate) mod checks;
mod export;
mod import;
mod lane;
mod wrapped;

pub(crate) use checks::cleanup_interrupted_import;
use export::{
    export_changes, export_documents, export_graph, export_memory_changes, export_memory_erasures,
    export_memory_items, export_memory_keys, export_memory_receipts, export_records,
};
pub use import::EmbeddedImportReport;
pub(crate) use import::{import_archive_verified, import_items, import_items_with_keys};

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use umbel_store::archive::{
    ArchiveDigestHasher, ArchiveHeads, ArchiveItem, ContentDigestHasher, MemoryArchiveState,
    base64url_decode,
};
use umbel_store::{ContentHash, SpaceSnapshot, StoreError, canonical_json};

use crate::error::{Fail, to_u64};
use crate::memory::keys::{self, KeyFile};
use crate::memory::seal::{Part, Seal};
use crate::move_state::{
    check_not_retired, check_not_retired_dir, lock_space_shared, read_store_id,
};
use crate::{DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, StoreOptions};

struct SnapshotConns {
    store_conn: Connection,
    memory_conn: Option<Connection>,
    _handle_lock: Option<crate::move_state::SpaceHandleLock>,
}

struct SnapshotHandle {
    conns: Mutex<Option<SnapshotConns>>,
    keys: KeyFile,
}

impl crate::move_state::CloseHandle for SnapshotHandle {
    fn close_handles(&self) {
        if let Ok(mut guard) = self.conns.lock() {
            *guard = None;
        }
        self.keys.close_idle();
    }
}

/// Consistent read-only snapshot of a space's stores, pinned with `BEGIN DEFERRED` + read query so
/// concurrent writers are never blocked.
pub(crate) struct EmbeddedSpaceSnapshot {
    space_dir: PathBuf,
    lock_timeout: Duration,
    space: String,
    store_id: String,
    memory_store_id: Option<String>,
    heads: ArchiveHeads,
    handle: Arc<SnapshotHandle>,
}

impl EmbeddedSpaceSnapshot {
    /// Open a consistent snapshot of `space` under `space_dir`.
    pub(crate) fn open(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
    ) -> Result<Self, StoreError> {
        Self::open_inner(space_dir, space, options, false)
    }

    /// Pin a read-only WAL snapshot while `meta.import_in_progress` is still active and
    /// `move.lock` is held exclusively by the importer (for post-import digest verification
    /// with zero concurrent-write window).
    pub(crate) fn open_pinned_for_verify(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
    ) -> Result<Self, StoreError> {
        Self::open_inner(space_dir, space, options, true)
    }

    fn open_inner(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        allow_import_mark: bool,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_dir(space_dir)?;
        let timeout = Duration::from_millis(options.lock_timeout_ms);
        // Public snapshot creation holds the shared space lock across pinning `store.sqlite3`,
        // checking `meta.import_in_progress`, and pinning `memory.sqlite3`, so a concurrent import
        // cannot commit between the two pins and produce a torn backup. The importer's private
        // verification path (`allow_import_mark == true`) already holds the exclusive lock.
        let _move_lock = if !allow_import_mark {
            Some(lock_space_shared(space_dir, timeout)?)
        } else {
            None
        };
        let store_path = space_dir.join(STORE_DIR).join(DATABASE_FILE);
        let store_conn = open_readonly(&store_path, timeout)?;
        // Pin the WAL snapshot immediately with a read statement inside `BEGIN DEFERRED`.
        store_conn
            .execute_batch("BEGIN DEFERRED")
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let doc_head: i64 = store_conn
            .query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                r.get(0)
            })
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if allow_import_mark {
            if let Some(mark) =
                crate::move_state::read_meta_retired(&store_conn).map_err(StoreError::from)?
            {
                return Err(StoreError::Retired {
                    to: Some(mark.target_backend),
                });
            }
        } else {
            check_not_retired(&store_conn, space_dir).map_err(StoreError::from)?;
        }
        let store_id = read_store_id(&store_conn)
            .map_err(StoreError::from)?
            .ok_or_else(|| StoreError::Corrupt("the store has no store_id recorded".to_owned()))?;

        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let (memory_conn, memory_store_id, mem_head) = if mem_path.is_file() {
            let conn = open_readonly(&mem_path, timeout)?;
            conn.execute_batch("BEGIN DEFERRED")
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let has_meta: bool = conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if !has_meta {
                (None, None, 0)
            } else {
                check_not_retired(&conn, space_dir).map_err(StoreError::from)?;
                let sid: Option<String> = conn
                    .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
                        r.get(0)
                    })
                    .optional()
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                match sid {
                    Some(sid) => {
                        let rev: i64 = conn
                            .query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                                r.get(0)
                            })
                            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                        (Some(conn), Some(sid), to_u64(rev)?)
                    }
                    None => (None, None, 0),
                }
            }
        } else {
            (None, None, 0)
        };

        // Lock order: `move.lock` (shared, held above when `!allow_import_mark`) before
        // `handle.lock` (shared). Holding `handle.lock` while the snapshot lives prevents another
        // process's `retire()` from destroying keys and then hitting a Windows sharing violation
        // while this snapshot still pins `store.sqlite3`.
        let handle_lock = if !allow_import_mark {
            Some(crate::move_state::lock_handle_shared(space_dir, timeout)?)
        } else {
            None
        };
        let keys = KeyFile::new(space_dir.join(STORE_DIR).join(KEYS_FILE), timeout);
        let handle = Arc::new(SnapshotHandle {
            conns: Mutex::new(Some(SnapshotConns {
                store_conn,
                memory_conn,
                _handle_lock: handle_lock,
            })),
            keys,
        });
        let weak: Weak<dyn crate::move_state::CloseHandle> =
            Arc::downgrade(&handle) as Weak<dyn crate::move_state::CloseHandle>;
        crate::move_state::register_space_handle(space_dir, weak, !allow_import_mark);
        Ok(Self {
            space_dir: space_dir.to_path_buf(),
            lock_timeout: timeout,
            space: space.to_owned(),
            store_id,
            memory_store_id,
            heads: ArchiveHeads {
                documents: to_u64(doc_head)?,
                memory: mem_head,
            },
            handle,
        })
    }
}

impl EmbeddedSpaceSnapshot {
    /// Stream every item when the caller ALREADY holds `move.lock` exclusively (used to verify
    /// post-import digests before releasing the import write exclusion).
    pub(crate) fn export_unlocked(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_dir(&self.space_dir)?;
        // Non-blocking lock prevents a re-entrant caller callback (e.g. calling `archive_digest()`
        // from inside an `export()` sink) from deadlocking on the same snapshot mutex.
        let guard = match self.handle.conns.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => return Err(StoreError::Busy),
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err(StoreError::Io("snapshot handle lock poisoned".to_owned()));
            }
        };
        let Some(conns) = guard.as_ref() else {
            check_not_retired_dir(&self.space_dir)?;
            return Err(StoreError::Retired { to: None });
        };
        export_documents(&conns.store_conn, sink)?;
        export_records(&conns.store_conn, sink)?;
        export_changes(&conns.store_conn, sink)?;
        export_graph(&conns.store_conn, sink)?;
        if let Some(mem_conn) = &conns.memory_conn {
            export_memory_items(mem_conn, sink)?;
            if let Some(sid) = &self.memory_store_id {
                export_memory_keys(mem_conn, sid, sink)?;
            }
            export_memory_changes(mem_conn, sink)?;
            export_memory_erasures(mem_conn, sink)?;
            export_memory_receipts(mem_conn, sink)?;
        }
        Ok(())
    }

    pub(crate) fn archive_digest_unlocked(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let mut hasher = ArchiveDigestHasher::new();
        self.export_unlocked(&mut |item| hasher.push(&item))?;
        Ok(hasher.finish())
    }

    pub(crate) fn content_digest_unlocked(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let mut hasher = ContentDigestHasher::new();
        let mut loaded_keys: Option<keys::Keys> = None;
        self.export_unlocked(&mut |item| {
            let plaintext_hash = match &item {
                ArchiveItem::Memory {
                    id,
                    version,
                    state: MemoryArchiveState::Live,
                    metadata,
                    sealed,
                    ..
                } => {
                    let sid = self.memory_store_id.as_deref().ok_or_else(|| {
                        StoreError::Corrupt(
                            "live memory exported without a memory store_id".to_owned(),
                        )
                    })?;
                    if loaded_keys.is_none() {
                        let loaded = self
                            .handle
                            .keys
                            .with(sid, |kc| keys::all(kc))
                            .map_err(StoreError::from)?;
                        loaded_keys = Some(loaded);
                    }
                    let all_keys = loaded_keys.as_ref().ok_or_else(|| {
                        StoreError::Corrupt("memory keys failed to load".to_owned())
                    })?;
                    let key = all_keys.require(id).map_err(StoreError::from)?;
                    let owner = metadata
                        .get("owner")
                        .and_then(Value::as_str)
                        .ok_or_else(|| {
                            StoreError::Corrupt(format!("memory `{id}` missing owner"))
                        })?;
                    let body_b64 = sealed.get("body").ok_or_else(|| {
                        StoreError::Corrupt(format!("memory `{id}` missing sealed.body"))
                    })?;
                    let body_blob = base64url_decode(body_b64)?;
                    let body_plain = Seal {
                        space: &self.space,
                        id,
                        owner,
                        part: Part::Body,
                    }
                    .open(key, &body_blob)?;
                    let body_val: Value = serde_json::from_slice(&body_plain)
                        .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                    let version_val: Value = match sealed.get("version") {
                        Some(b64) => {
                            let blob = base64url_decode(b64)?;
                            let plain = Seal {
                                space: &self.space,
                                id,
                                owner,
                                part: Part::Version(*version),
                            }
                            .open(key, &blob)?;
                            serde_json::from_slice(&plain)
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?
                        }
                        None => Value::Null,
                    };
                    let canonical = canonical_json(&json!({
                        "body": body_val,
                        "version": version_val,
                    }));
                    Some(ContentHash::of(canonical.as_bytes()))
                }
                _ => None,
            };
            hasher.push(&item, plaintext_hash)
        })?;
        Ok(hasher.finish())
    }
}

impl SpaceSnapshot for EmbeddedSpaceSnapshot {
    fn heads(&self) -> ArchiveHeads {
        self.heads
    }

    fn store_id(&self) -> &str {
        &self.store_id
    }

    fn memory_store_id(&self) -> Option<&str> {
        self.memory_store_id.as_deref()
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        // Retire takes `move.lock` exclusively and writes `moved.json` before it destroys
        // anything, so an export holding it shared either finishes first or sees the space
        // retired: a snapshot opened before a retire never streams after it returns.
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.export_unlocked(sink)
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.archive_digest_unlocked()
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.content_digest_unlocked()
    }
}

fn open_readonly(path: &Path, timeout: Duration) -> Result<Connection, StoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    conn.busy_timeout(timeout)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(conn)
}

/// Whether `store.sqlite3` inside `tx` holds zero documents, records, changes, nodes and edges.
pub(crate) fn is_store_tx_empty(conn: &Connection) -> Result<bool, Fail> {
    for table in [
        "documents",
        "records",
        "record_kinds",
        "changes",
        "nodes",
        "edges",
    ] {
        let count: i64 =
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
        if count > 0 {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Whether `memory.sqlite3` at `path` holds zero records, versions, changes and tombstones.
pub(crate) fn is_memory_empty(path: &Path, options: StoreOptions) -> Result<bool, StoreError> {
    if !path.is_file() {
        return Ok(true);
    }
    let conn = open_readonly(path, Duration::from_millis(options.lock_timeout_ms))?;
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |r| r.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let user_version: u32 = conn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if user_version > crate::memory::schema::MEMORY_SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: user_version,
            supported: crate::memory::schema::MEMORY_SCHEMA_VERSION,
        });
    }
    if !has_meta {
        if user_version != 0 {
            return Err(StoreError::Corrupt(format!(
                "existing memory.sqlite3 has no meta table but user_version {user_version}"
            )));
        }
        return Ok(!checks::has_non_sqlite_objects(&conn)?);
    }
    if user_version == 0 {
        return Err(StoreError::Corrupt(
            "existing memory.sqlite3 has meta table but user_version 0".to_owned(),
        ));
    }
    for table in [
        "records",
        "versions",
        "changes",
        "tombstones",
        "capture_erasures",
        "idempotency",
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if count > 0 {
            return Ok(false);
        }
    }
    for table in ["pending_wrapped_records", "pending_wrapped_versions"] {
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                [table],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if exists {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if count > 0 {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn enum_to_text<T: serde::Serialize>(value: &T) -> Result<String, StoreError> {
    match serde_json::to_value(value) {
        Ok(Value::String(text)) => Ok(text),
        _ => Err(StoreError::Corrupt(
            "enum did not serialize to string".to_owned(),
        )),
    }
}

/// Check whether both `store.sqlite3` and `memory.sqlite3` under `space_dir` are empty (or
/// absent) without creating or provisioning either file. Any interrupted multi-DB import
/// (`meta.import_in_progress`) is cleaned up first.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn is_space_empty_readonly(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    check_not_retired_dir(space_dir)?;
    cleanup_interrupted_import(space_dir, options)?;
    let store_dir = space_dir.join(STORE_DIR);
    let store_path = store_dir.join(DATABASE_FILE);
    if store_path.is_file() {
        let conn = open_readonly(&store_path, Duration::from_millis(options.lock_timeout_ms))?;
        check_not_retired(&conn, space_dir).map_err(StoreError::from)?;
        let has_changes: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'changes')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_changes && !is_store_tx_empty(&conn).map_err(StoreError::from)? {
            return Ok(false);
        }
    }
    let mem_path = store_dir.join(MEMORY_FILE);
    Ok(!mem_path.is_file() || is_memory_empty(&mem_path, options)?)
}

/// Path helper used by `admin.rs`.
pub(crate) fn space_store_path(space_dir: &Path) -> PathBuf {
    space_dir.join(STORE_DIR).join(DATABASE_FILE)
}

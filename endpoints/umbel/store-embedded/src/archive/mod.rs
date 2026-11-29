//! Consistent space snapshots, archive v1 `export` / `import`, and section 6.1 digests
//! (`archive_digest` and `content_digest`) for `umbel-store-embedded`.
//!
//! `export.rs` writes a snapshot's items, `import.rs` reads them into an empty space, and
//! `time.rs` parses the archive's timestamps.

mod checks;
mod export;
mod import;
mod lane;
mod time;

use export::{
    export_changes, export_documents, export_graph, export_memory_changes, export_memory_erasures,
    export_memory_items, export_memory_keys, export_memory_receipts, export_records,
};
pub(crate) use import::import_items;
pub(crate) use time::parse_rfc3339_ms;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{Value, json};
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, MemoryArchiveState, archive_digest, content_digest,
};
use umbel_store::{ContentHash, SpaceSnapshot, StoreError, canonical_json};

use crate::error::{Fail, to_u64};
use crate::memory::keys::{self, KeyFile};
use crate::memory::seal::{Part, Seal};
use crate::move_state::{
    check_not_retired, check_not_retired_dir, lock_space_shared, read_store_id,
};
use crate::{DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, StoreOptions};

/// Consistent read-only snapshot of a space's stores, pinned with `BEGIN DEFERRED` + read query so
/// concurrent writers are never blocked.
pub(crate) struct EmbeddedSpaceSnapshot {
    space_dir: PathBuf,
    lock_timeout: Duration,
    space: String,
    store_id: String,
    memory_store_id: Option<String>,
    heads: ArchiveHeads,
    store_conn: Connection,
    memory_conn: Option<Connection>,
    keys: KeyFile,
}

impl EmbeddedSpaceSnapshot {
    /// Open a consistent snapshot of `space` under `space_dir`.
    pub(crate) fn open(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_dir(space_dir)?;
        let timeout = Duration::from_millis(options.lock_timeout_ms);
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
        check_not_retired(&store_conn, space_dir).map_err(StoreError::from)?;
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

        let keys = KeyFile::new(space_dir.join(STORE_DIR).join(KEYS_FILE), timeout);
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
            store_conn,
            memory_conn,
            keys,
        })
    }

    fn collect_items(&self) -> Result<Vec<ArchiveItem>, StoreError> {
        let mut items = Vec::new();
        self.export(&mut |item| {
            items.push(item);
            Ok(())
        })?;
        Ok(items)
    }
}

impl SpaceSnapshot for EmbeddedSpaceSnapshot {
    fn heads(&self) -> ArchiveHeads {
        self.heads
    }

    fn store_id(&self) -> &str {
        &self.store_id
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
        check_not_retired_dir(&self.space_dir)?;
        export_documents(&self.store_conn, sink)?;
        export_records(&self.store_conn, sink)?;
        export_changes(&self.store_conn, sink)?;
        export_graph(&self.store_conn, sink)?;
        if let Some(mem_conn) = &self.memory_conn {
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

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let items = self.collect_items()?;
        archive_digest(&items)
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let items = self.collect_items()?;
        let mut plaintext_hashes: HashMap<(String, u32), ContentHash> = HashMap::new();
        if let (Some(mem_conn), Some(sid)) = (&self.memory_conn, &self.memory_store_id) {
            let has_live = items.iter().any(|item| {
                matches!(
                    item,
                    ArchiveItem::Memory {
                        state: MemoryArchiveState::Live,
                        ..
                    }
                )
            });
            if has_live {
                self.keys
                    .with(sid, |kc| {
                        let all_keys = keys::all(kc)?;
                        let mut stmt = mem_conn.prepare(
                            "SELECT r.id, r.owner, r.sealed, v.record_version, v.sealed
                             FROM records r JOIN versions v ON v.id = r.id
                             ORDER BY r.id, v.record_version",
                        )?;
                        let mut rows = stmt.query([])?;
                        while let Some(row) = rows.next()? {
                            let id: String = row.get(0)?;
                            let owner: String = row.get(1)?;
                            let body_blob: Vec<u8> = row.get(2)?;
                            let version: u32 = row.get(3)?;
                            let version_blob: Option<Vec<u8>> = row.get(4)?;
                            let key = all_keys.require(&id)?;
                            let body_plain = Seal {
                                space: &self.space,
                                id: &id,
                                owner: &owner,
                                part: Part::Body,
                            }
                            .open(key, &body_blob)?;
                            let body_val: Value = serde_json::from_slice(&body_plain)
                                .map_err(|_| StoreError::SealInvalid { id: id.clone() })?;
                            let version_val: Value = match version_blob {
                                Some(blob) => {
                                    let plain = Seal {
                                        space: &self.space,
                                        id: &id,
                                        owner: &owner,
                                        part: Part::Version(version),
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
                            plaintext_hashes
                                .insert((id, version), ContentHash::of(canonical.as_bytes()));
                        }
                        Ok(())
                    })
                    .map_err(StoreError::from)?;
            }
        }
        content_digest(&items, |id, version| {
            Ok(plaintext_hashes.get(&(id.to_owned(), version)).cloned())
        })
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
    for table in ["documents", "records", "changes", "nodes", "edges"] {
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
    if !has_meta {
        return Ok(true);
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

/// Path helper used by `admin.rs`.
pub(crate) fn space_store_path(space_dir: &Path) -> PathBuf {
    space_dir.join(STORE_DIR).join(DATABASE_FILE)
}

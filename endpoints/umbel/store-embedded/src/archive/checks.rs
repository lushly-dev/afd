//! What an import checks across items before it writes, and how it returns a target to empty
//! when its second database fails after the first committed.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use rusqlite::TransactionBehavior;
use umbel_store::StoreError;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};

use crate::SqliteStore;
use crate::error::Fail;
use crate::memory::keys;

/// Refuse an archive whose items name one thing twice, a memory record both live and erased, or a
/// change without the access, owner or charge it was recorded with. Item-by-item validation
/// cannot see these, and each would otherwise fail a write after another had committed.
pub(super) fn check_items(items: &[ArchiveItem]) -> Result<(), StoreError> {
    let mut seen = HashSet::new();
    let mut live = HashSet::new();
    let mut erased = HashSet::new();
    for item in items {
        if !seen.insert(item.sort_key()) {
            return Err(StoreError::invalid(format!(
                "the archive names one {} item twice",
                item.file_name()
            )));
        }
        match item {
            ArchiveItem::Memory { id, state, .. } => {
                if *state == MemoryArchiveState::Live {
                    live.insert(id.as_str());
                } else {
                    erased.insert(id.as_str());
                }
            }
            ArchiveItem::Change { access: None, .. } => {
                return Err(StoreError::invalid(
                    "a change archive item must carry the access it was recorded with",
                ));
            }
            ArchiveItem::MemoryChange {
                access,
                owner,
                bytes,
                ..
            } if access.is_none() || owner.is_none() || bytes.is_none() => {
                return Err(StoreError::invalid(
                    "a memory-change archive item must carry its access, owner and bytes",
                ));
            }
            _ => {}
        }
    }
    if live.intersection(&erased).next().is_some() {
        return Err(StoreError::invalid(
            "the archive holds a memory record both live and erased",
        ));
    }
    Ok(())
}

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

/// Delete every row an import wrote to `store.sqlite3`, which it found empty, in one transaction.
pub(super) fn clear_store(sqlite: &SqliteStore) -> Result<(), StoreError> {
    sqlite.pool().with_raw(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON")?;
        let tables: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table'
                 AND name NOT IN ('meta', 'graph_applied') AND name NOT LIKE 'sqlite_%'",
            )?;
            stmt.query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?
        };
        for table in tables {
            tx.execute(&format!("DELETE FROM \"{table}\""), [])?;
        }
        tx.execute("UPDATE graph_applied SET rev = 0 WHERE id = 1", [])?;
        tx.commit()?;
        Ok::<_, Fail>(())
    })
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

/// Delete every row an import wrote to a `memory.sqlite3` that was there, and empty, before it.
pub(super) fn clear_memory(mem_path: &Path, timeout: Duration) -> Result<(), StoreError> {
    let mut conn = crate::memory::pool::connect(mem_path, timeout).map_err(StoreError::from)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    for table in [
        "record_access",
        "observations",
        "versions",
        "change_access",
        "changes",
        "tombstones",
        "capture_erasures",
        "idempotency",
        "records",
    ] {
        tx.execute(&format!("DELETE FROM {table}"), [])
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    // What a rebuild derived from the rows is derived again by the next one.
    tx.execute_batch("DROP TABLE IF EXISTS records_fts; DROP TABLE IF EXISTS record_derived;")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))
}

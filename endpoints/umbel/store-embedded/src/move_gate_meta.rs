//! The `meta` a move gate check reads from a database: through the operation's own connection
//! when it is to the file at the path ([`crate::idle`]), else by path.

use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;
use umbel_store::StoreError;

use super::GateContext;
use crate::idle::{FileId, is_file_at};
use crate::move_state::{
    check_no_legacy_meta_keys, read_db_meta_unlocked, read_meta_frozen,
    read_meta_import_in_progress, read_store_id,
};
use crate::{DATABASE_FILE, STORE_DIR};

pub(super) struct DbMetaSnapshot {
    pub(super) store_id: Option<String>,
    pub(super) frozen: bool,
    pub(super) import_in_progress: bool,
}

pub(super) fn read_conn_meta_snapshot(
    conn: &Connection,
) -> Result<Option<DbMetaSnapshot>, StoreError> {
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| StoreError::from(crate::error::Fail::Sql(e)))?;
    if !has_meta {
        return Ok(None);
    }
    check_no_legacy_meta_keys(conn).map_err(StoreError::from)?;
    let store_id = read_store_id(conn).map_err(StoreError::from)?;
    let frozen = read_meta_frozen(conn).map_err(StoreError::from)?.is_some();
    let import_in_progress = read_meta_import_in_progress(conn)
        .map_err(StoreError::from)?
        .is_some();
    Ok(Some(DbMetaSnapshot {
        store_id,
        frozen,
        import_in_progress,
    }))
}

/// `meta` of `db_file` (`store.sqlite3` or `memory.sqlite3`) by path; only the store has an
/// import marker.
pub(super) fn read_path_meta_snapshot(
    space_dir: &Path,
    db_file: &str,
    timeout: Duration,
) -> Result<Option<DbMetaSnapshot>, StoreError> {
    read_db_meta_unlocked(space_dir, db_file, timeout, |conn| {
        Ok(DbMetaSnapshot {
            store_id: read_store_id(conn)?,
            frozen: read_meta_frozen(conn)?.is_some(),
            import_in_progress: db_file == DATABASE_FILE
                && read_meta_import_in_progress(conn)?.is_some(),
        })
    })
}

/// `file`'s `meta.store_id`: from `conn` when its pool opened `opened` and the path still names it
/// ([`is_file_at`]), else re-read by path.
pub(super) fn on_disk_id(
    ctx: &GateContext<'_>,
    file: &str,
    conn: Option<&Connection>,
    opened: Option<FileId>,
) -> Result<Option<String>, StoreError> {
    let path = ctx.space_dir.join(STORE_DIR).join(file);
    if let Some(conn) = conn.filter(|_| is_file_at(&path, opened)) {
        return Ok(read_conn_meta_snapshot(conn)?.and_then(|s| s.store_id));
    }
    let _turn = crate::limit::enter(ctx.limit, ctx.timeout)?;
    Ok(read_path_meta_snapshot(ctx.space_dir, file, ctx.timeout)?.and_then(|s| s.store_id))
}

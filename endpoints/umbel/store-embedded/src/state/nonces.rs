//! Embedded [`NonceStore`] over SQLite (`state/shared/nonces.sqlite3`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, TransactionBehavior, params};
use umbel_store::state::{MAX_KEEP_MS, MAX_KEY_BYTES, NonceStore, StateError, StateResult};

use super::{check_blocking, map_sql_state, open_patiently, state_failed};
use crate::files::{ensure_dir_private, ensure_file_private};

const STORE: &str = "nonces";
const SCHEMA_VERSION: i64 = 1;
const PURGE_BATCH: i64 = 64;

/// SQLite nonce store opened lazily on first use.
pub struct SqliteNonces {
    path: PathBuf,
    lock_timeout_ms: u64,
    connection: Mutex<Option<Connection>>,
}

impl std::fmt::Debug for SqliteNonces {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteNonces").finish_non_exhaustive()
    }
}

impl SqliteNonces {
    /// Prepare a nonce store at `path`, waiting up to `lock_timeout_ms` for another writer.
    /// Creates nothing until the first [`NonceStore::consume`].
    #[must_use]
    pub fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            path: path.to_path_buf(),
            lock_timeout_ms,
            connection: Mutex::new(None),
        }
    }

    fn open(&self) -> StateResult<Connection> {
        let path = &self.path;
        if let Some(dir) = path.parent() {
            ensure_dir_private(dir).map_err(|e| state_failed(STORE, e))?;
        }
        ensure_file_private(path).map_err(|e| state_failed(STORE, e))?;
        let conn = Connection::open(path).map_err(|e| map_sql_state(STORE, &e))?;
        crate::busy::set_busy_timeout(&conn, Duration::from_millis(self.lock_timeout_ms))
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(state_failed(
                STORE,
                format!("the store could not enter WAL mode (it reports {mode})"),
            ));
        }
        conn.execute_batch(
            "PRAGMA synchronous = NORMAL;
             PRAGMA secure_delete = ON;
             BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS spent (
                 key TEXT PRIMARY KEY NOT NULL,
                 at_ms INTEGER NOT NULL,
                 expires_ms INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS spent_expires ON spent (expires_ms);
             COMMIT;",
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        match version {
            0 => conn
                .execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))
                .map_err(|e| map_sql_state(STORE, &e))?,
            SCHEMA_VERSION => {}
            other => {
                return Err(state_failed(
                    STORE,
                    format!(
                        "the store has schema version {other}; this host reads {SCHEMA_VERSION}"
                    ),
                ));
            }
        }
        Ok(conn)
    }

    /// Export all rows `(key, at_ms, expires_ms)` sorted by `key` for `store-move --state`.
    /// Returns empty when the file does not exist yet.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    pub fn export_all(&self) -> StateResult<Vec<(String, i64, i64)>> {
        check_blocking(STORE)?;
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let conn = super::open_readonly(STORE, &self.path, self.lock_timeout_ms)?;
        Self::export_from_conn(&conn)
    }

    pub(crate) fn export_from_conn(conn: &Connection) -> StateResult<Vec<(String, i64, i64)>> {
        let version = super::read_user_version(STORE, conn)?;
        let has_spent = super::table_exists(STORE, conn, "spent")?;
        match (version, has_spent) {
            (0, false) => {
                super::ensure_empty_v0(STORE, conn)?;
                return Ok(Vec::new());
            }
            (SCHEMA_VERSION, true) => {
                super::ensure_exact_schema(
                    STORE,
                    conn,
                    &[("spent", &["key", "at_ms", "expires_ms"])],
                    &[],
                )?;
            }
            (0, true) | (SCHEMA_VERSION, false) => {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "inconsistent nonces schema (version {version}, spent table present={has_spent})"
                    ),
                });
            }
            (other, _) => {
                return Err(state_failed(
                    STORE,
                    format!(
                        "the store has schema version {other}; this host reads {SCHEMA_VERSION}"
                    ),
                ));
            }
        }
        let mut stmt = conn
            .prepare("SELECT key, at_ms, expires_ms FROM spent ORDER BY key ASC")
            .map_err(|e| map_sql_state(STORE, &e))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| map_sql_state(STORE, &e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| map_sql_state(STORE, &e))?;
        Ok(rows)
    }
}

impl NonceStore for SqliteNonces {
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        check_blocking(STORE)?;
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
        if key.is_empty() || key.len() > MAX_KEY_BYTES {
            return Ok(false);
        }
        let mut guard = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            *guard = Some(open_patiently(STORE, self.lock_timeout_ms, || self.open())?);
        }
        let Some(connection) = guard.as_mut() else {
            return Err(state_failed(STORE, "the store is not open"));
        };
        let keep = expires_ms.clamp(now_ms, now_ms.saturating_add(MAX_KEEP_MS));
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_sql_state(STORE, &e))?;
        let inserted = transaction
            .execute(
                "INSERT INTO spent (key, at_ms, expires_ms) VALUES (?1, ?2, ?3)
                 ON CONFLICT (key) DO NOTHING",
                params![key, now_ms, keep],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        transaction
            .execute(
                "DELETE FROM spent WHERE key IN
                     (SELECT key FROM spent WHERE expires_ms < ?1 LIMIT ?2)",
                params![now_ms, PURGE_BATCH],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        transaction.commit().map_err(|e| map_sql_state(STORE, &e))?;
        Ok(inserted == 1)
    }
}

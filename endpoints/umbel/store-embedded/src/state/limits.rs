//! Embedded [`LimitStore`] over SQLite (`state/shared/limits.sqlite3`).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use umbel_store::state::{Admission, LimitStore, StateError, StateResult};

use super::{check_blocking, map_sql_state, open_patiently, state_failed};
use crate::files::{ensure_dir_private, ensure_file_private};

const STORE: &str = "limits";
const SCHEMA_VERSION: i64 = 2;
const PURGE_BATCH: i64 = 64;

/// SQLite sliding-window request and read-byte limit store (WAL, mode 0600).
pub struct SqliteLimits {
    path: PathBuf,
    connection: Mutex<Connection>,
}

impl std::fmt::Debug for SqliteLimits {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteLimits").finish_non_exhaustive()
    }
}

impl SqliteLimits {
    /// Open (creating when missing) the limit store at `path`, waiting up to `lock_timeout_ms`.
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] when the file cannot be created, opened, set up, or
    /// holds an unknown schema version.
    pub fn open(path: &Path, lock_timeout_ms: u64) -> StateResult<Self> {
        check_blocking(STORE)?;
        let _move_guard = super::acquire_sqlite_write_guard(path, STORE)?;
        let connection = open_patiently(STORE, lock_timeout_ms, || {
            Self::open_connection(path, lock_timeout_ms)
        })?;
        Ok(Self {
            path: path.to_path_buf(),
            connection: Mutex::new(connection),
        })
    }

    fn open_connection(path: &Path, lock_timeout_ms: u64) -> StateResult<Connection> {
        if let Some(dir) = path.parent() {
            ensure_dir_private(dir).map_err(|e| state_failed(STORE, e))?;
        }
        ensure_file_private(path).map_err(|e| state_failed(STORE, e))?;
        let connection = Connection::open(path).map_err(|e| map_sql_state(STORE, &e))?;
        crate::busy::set_busy_timeout(&connection, Duration::from_millis(lock_timeout_ms))
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mode: String = connection
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(state_failed(
                STORE,
                format!("the store could not enter WAL mode (it reports {mode})"),
            ));
        }
        connection
            .execute_batch(
                "PRAGMA synchronous = NORMAL;
                 PRAGMA secure_delete = ON;
                 BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS hits (
                     key TEXT NOT NULL,
                     at_ms INTEGER NOT NULL,
                     expires_ms INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS hits_key_at ON hits (key, at_ms);
                 CREATE INDEX IF NOT EXISTS hits_expires ON hits (expires_ms);
                 CREATE TABLE IF NOT EXISTS bytes (
                     key TEXT NOT NULL,
                     at_ms INTEGER NOT NULL,
                     amount INTEGER NOT NULL,
                     expires_ms INTEGER NOT NULL
                 );
                 CREATE INDEX IF NOT EXISTS bytes_key_at ON bytes (key, at_ms);
                 CREATE INDEX IF NOT EXISTS bytes_expires ON bytes (expires_ms);
                 COMMIT;",
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        match version {
            0 | 1 => connection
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
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| {
                i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
            });
        connection
            .execute("DELETE FROM hits WHERE expires_ms <= ?1", params![now])
            .map_err(|e| map_sql_state(STORE, &e))?;
        connection
            .execute("DELETE FROM bytes WHERE expires_ms <= ?1", params![now])
            .map_err(|e| map_sql_state(STORE, &e))?;
        Ok(connection)
    }

    fn decide(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> StateResult<Vec<Admission>> {
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
        let mut connection = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_sql_state(STORE, &e))?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut decided = Vec::with_capacity(hits.len());
        let mut counted: i64 = 0;
        let mut newest = i64::MIN;
        for (key, now_ms) in hits {
            let admission = count(&transaction, key, limit, window_ms, *now_ms)
                .map_err(|e| map_sql_state(STORE, &e))?;
            if admission == Admission::Allowed {
                counted += 1;
                newest = newest.max(*now_ms);
            }
            decided.push(admission);
        }
        if counted > 0 {
            transaction
                .prepare_cached(
                    "DELETE FROM hits WHERE rowid IN
                         (SELECT rowid FROM hits WHERE expires_ms <= ?1 LIMIT ?2)",
                )
                .and_then(|mut statement| {
                    statement.execute(params![newest, PURGE_BATCH.saturating_mul(counted)])
                })
                .map_err(|e| map_sql_state(STORE, &e))?;
        }
        transaction.commit().map_err(|e| map_sql_state(STORE, &e))?;
        Ok(decided)
    }
}

fn count(
    transaction: &rusqlite::Transaction<'_>,
    key: &str,
    limit: i64,
    window_ms: i64,
    now_ms: i64,
) -> Result<Admission, rusqlite::Error> {
    let since = now_ms.saturating_sub(window_ms);
    let counted: i64 = transaction
        .prepare_cached("SELECT COUNT(*) FROM hits WHERE key = ?1 AND at_ms > ?2")?
        .query_row(params![key, since], |row| row.get(0))?;
    if counted >= limit {
        let holding: Option<i64> = transaction
            .prepare_cached(
                "SELECT at_ms FROM hits WHERE key = ?1 AND at_ms > ?2
                 ORDER BY at_ms LIMIT 1 OFFSET ?3",
            )?
            .query_row(params![key, since, counted - limit], |row| row.get(0))
            .optional()?;
        let leaves = holding.unwrap_or(now_ms).saturating_add(window_ms);
        return Ok(Admission::Refused {
            retry_after_ms: leaves.saturating_sub(now_ms).max(1),
        });
    }
    transaction
        .prepare_cached("INSERT INTO hits (key, at_ms, expires_ms) VALUES (?1, ?2, ?3)")?
        .execute(params![key, now_ms, now_ms.saturating_add(window_ms)])?;
    Ok(Admission::Allowed)
}

impl SqliteLimits {
    /// Export all `hits` `(key, at_ms, expires_ms)` and `bytes` `(key, at_ms, amount, expires_ms)`
    /// sorted deterministically directly from `path` using a read-only SQLite connection (safe
    /// while [`super::SqliteWriteFreeze`] holds `BEGIN IMMEDIATE`).
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    #[allow(clippy::type_complexity)]
    pub fn export_all_from_path(
        path: &Path,
        lock_timeout_ms: u64,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        check_blocking(STORE)?;
        if !path.exists() {
            return Ok((Vec::new(), Vec::new()));
        }
        let conn = super::open_readonly(STORE, path, lock_timeout_ms)?;
        Self::export_from_conn(&conn)
    }

    /// Export all `hits` `(key, at_ms, expires_ms)` and `bytes` `(key, at_ms, amount, expires_ms)`
    /// sorted deterministically for `store-move --state`.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    #[allow(clippy::type_complexity)]
    pub fn export_all(
        &self,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        check_blocking(STORE)?;
        let conn = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::export_from_conn(&conn)
    }

    #[allow(clippy::type_complexity)]
    pub(crate) fn export_from_conn(
        conn: &Connection,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        let version = super::read_user_version(STORE, conn)?;
        let has_hits = super::table_exists(STORE, conn, "hits")?;
        let has_bytes = super::table_exists(STORE, conn, "bytes")?;
        match (version, has_hits, has_bytes) {
            (0, false, false) => {
                super::ensure_empty_v0(STORE, conn)?;
                return Ok((Vec::new(), Vec::new()));
            }
            (1, true, false) => {
                super::ensure_exact_schema(
                    STORE,
                    conn,
                    &[("hits", &["key", "at_ms", "expires_ms"])],
                    &[],
                )?;
            }
            (1 | SCHEMA_VERSION, true, true) => {
                super::ensure_exact_schema(
                    STORE,
                    conn,
                    &[
                        ("hits", &["key", "at_ms", "expires_ms"]),
                        ("bytes", &["key", "at_ms", "amount", "expires_ms"]),
                    ],
                    &[],
                )?;
            }
            (0 | 1 | SCHEMA_VERSION, _, _) => {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "inconsistent limits schema (version {version}, hits={has_hits}, bytes={has_bytes})"
                    ),
                });
            }
            (other, _, _) => {
                return Err(state_failed(
                    STORE,
                    format!(
                        "the store has schema version {other}; this host reads {SCHEMA_VERSION}"
                    ),
                ));
            }
        }
        let mut h_stmt = conn
            .prepare("SELECT key, at_ms, expires_ms FROM hits")
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut hits: Vec<(String, i64, i64)> = h_stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| map_sql_state(STORE, &e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut bytes = if has_bytes {
            let mut b_stmt = conn
                .prepare("SELECT key, at_ms, amount, expires_ms FROM bytes")
                .map_err(|e| map_sql_state(STORE, &e))?;
            b_stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(|e| map_sql_state(STORE, &e))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| map_sql_state(STORE, &e))?
        } else {
            Vec::new()
        };
        hits.sort();
        bytes.sort();
        Ok((hits, bytes))
    }
}

impl LimitStore for SqliteLimits {
    fn hit(&self, key: &str, limit: u64, window_ms: i64, now_ms: i64) -> StateResult<Admission> {
        check_blocking(STORE)?;
        self.decide(&[(key, now_ms)], limit, window_ms)
            .map(|decided| decided[0])
    }

    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<StateResult<Admission>> {
        if let Err(error) = check_blocking(STORE) {
            return vec![Err(error); hits.len()];
        }
        match self.decide(hits, limit, window_ms) {
            Ok(decided) => decided.into_iter().map(Ok).collect(),
            Err(error) => vec![Err(error); hits.len()],
        }
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> StateResult<Admission> {
        check_blocking(STORE)?;
        let connection = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let since = now_ms.saturating_sub(window_ms);
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let mut statement = connection
            .prepare_cached(
                "SELECT at_ms, amount FROM bytes WHERE key = ?1 AND at_ms > ?2 ORDER BY at_ms",
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        let rows: Vec<(i64, i64)> = statement
            .query_map(params![key, since], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| map_sql_state(STORE, &e))?
            .collect::<Result<_, _>>()
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut total: i64 = rows
            .iter()
            .fold(0, |sum, (_, amount)| sum.saturating_add(*amount));
        if total < limit {
            return Ok(Admission::Allowed);
        }
        let mut leaves = now_ms.saturating_add(window_ms);
        for (at, amount) in &rows {
            total = total.saturating_sub(*amount);
            if total < limit {
                leaves = at.saturating_add(window_ms);
                break;
            }
        }
        Ok(Admission::Refused {
            retry_after_ms: leaves.saturating_sub(now_ms).max(1),
        })
    }

    fn bytes_add(&self, key: &str, bytes: u64, window_ms: i64, now_ms: i64) -> StateResult<()> {
        check_blocking(STORE)?;
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
        let mut connection = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| map_sql_state(STORE, &e))?;
        transaction
            .execute(
                "INSERT INTO bytes (key, at_ms, amount, expires_ms) VALUES (?1, ?2, ?3, ?4)",
                params![
                    key,
                    now_ms,
                    i64::try_from(bytes).unwrap_or(i64::MAX),
                    now_ms.saturating_add(window_ms)
                ],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        transaction
            .execute(
                "DELETE FROM bytes WHERE rowid IN
                     (SELECT rowid FROM bytes WHERE expires_ms <= ?1 LIMIT ?2)",
                params![now_ms, PURGE_BATCH],
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        transaction.commit().map_err(|e| map_sql_state(STORE, &e))
    }
}

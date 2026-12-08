//! Embedded SQLite implementation of [`umbel_store::state::UsageStore`]
//! (`state/usage/usage.sqlite3`, schema `user_version` 1).

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::Value;
use umbel_store::state::{
    PURGE_BATCH, Readable, StateError, StateResult, UsageCreation, UsagePage, UsageQuery,
    UsageStore,
};

use crate::files::{ensure_dir_private, ensure_file_private};
use crate::time::parse_rfc3339_ms;

use super::{check_blocking, map_sql_state, open_patiently, state_failed};

/// Store name in errors and logs.
const STORE: &str = "usage";
const SCHEMA_VERSION: i64 = 1;
const MINUTE_MS: i64 = 60_000;

/// SQLite-backed content-free usage event store.
pub struct SqliteUsage {
    path: PathBuf,
    lock_timeout_ms: u64,
    connection: Mutex<Option<Connection>>,
    reader: Mutex<Option<Connection>>,
    truncation_owed: AtomicBool,
}

impl std::fmt::Debug for SqliteUsage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteUsage").finish_non_exhaustive()
    }
}

fn text<'a>(record: &'a Value, member: &str) -> Option<&'a str> {
    record.get(member).and_then(Value::as_str)
}

fn at_ms(record: &Value) -> Option<i64> {
    parse_rfc3339_ms(text(record, "at")?)
}

fn truncate_log(conn: &Connection) -> bool {
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
    })
    .is_ok_and(|(busy, log)| busy == 0 && log <= 0)
}

fn purge_in(tx: &rusqlite::Transaction<'_>, keep_from_ms: i64) -> StateResult<u64> {
    let rows = tx
        .execute(
            "DELETE FROM usage WHERE seq IN
                 (SELECT seq FROM usage WHERE at_ms < ?1 ORDER BY at_ms LIMIT ?2)",
            params![keep_from_ms, PURGE_BATCH],
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
    let drops = tx
        .execute(
            "DELETE FROM drops WHERE minute_ms + ?2 <= ?1",
            params![keep_from_ms, MINUTE_MS],
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
    Ok((rows + drops) as u64)
}

impl SqliteUsage {
    /// Create a lazy handle to the SQLite usage store at `path`.
    #[must_use]
    pub fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            path: path.to_path_buf(),
            lock_timeout_ms,
            connection: Mutex::new(None),
            reader: Mutex::new(None),
            truncation_owed: AtomicBool::new(false),
        }
    }

    /// Whether a previous purge's WAL truncation is still pending retry.
    #[must_use]
    pub fn truncation_owed(&self) -> bool {
        self.truncation_owed.load(Ordering::SeqCst)
    }

    fn settle_log(&self, conn: &Connection, purged: u64) {
        if purged > 0 || self.truncation_owed.load(Ordering::SeqCst) {
            self.truncation_owed
                .store(!truncate_log(conn), Ordering::SeqCst);
        }
    }

    fn read<T>(&self, work: impl FnOnce(&Connection) -> StateResult<T>) -> StateResult<Option<T>> {
        let mut guard = self
            .reader
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            if !self.path.is_file() {
                return Ok(None);
            }
            let conn = Connection::open_with_flags(
                &self.path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
            crate::busy::set_busy_timeout(&conn, Duration::from_millis(self.lock_timeout_ms))
                .map_err(|e| map_sql_state(STORE, &e))?;
            *guard = Some(conn);
        }
        let Some(conn) = guard.as_ref() else {
            return Err(state_failed(STORE, "the store is not open"));
        };
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| map_sql_state(STORE, &e))?;
        match version {
            SCHEMA_VERSION => work(conn).map(Some),
            0 => Ok(None),
            other => Err(state_failed(
                STORE,
                format!("the store has schema version {other}; this host reads {SCHEMA_VERSION}"),
            )),
        }
    }

    fn with<T>(
        &self,
        create: bool,
        work: impl FnOnce(&mut Connection) -> StateResult<T>,
    ) -> StateResult<Option<T>> {
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
        let mut guard = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.is_none() {
            if !create && !self.path.is_file() {
                return Ok(None);
            }
            let conn = open_patiently(STORE, self.lock_timeout_ms, || self.open())?;
            *guard = Some(conn);
        }
        let Some(conn) = guard.as_mut() else {
            return Err(state_failed(STORE, "the store is not open"));
        };
        work(conn).map(Some)
    }

    fn open(&self) -> StateResult<Connection> {
        let path = &self.path;
        if let Some(dir) = path.parent() {
            if !dir.parent().is_some_and(Path::is_dir) {
                return Err(state_failed(
                    STORE,
                    "the workspace's state directory does not exist",
                ));
            }
            ensure_dir_private(dir).map_err(|e| state_failed(STORE, e))?;
        }
        ensure_file_private(path).map_err(|e| state_failed(STORE, e))?;
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| map_sql_state(STORE, &e))?;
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
            "PRAGMA synchronous = FULL;
             PRAGMA secure_delete = ON;
             BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS usage (
                 seq INTEGER PRIMARY KEY AUTOINCREMENT,
                 id TEXT NOT NULL UNIQUE,
                 at_ms INTEGER NOT NULL,
                 principal TEXT,
                 actor TEXT,
                 method TEXT NOT NULL,
                 task TEXT,
                 command TEXT,
                 record TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS usage_at ON usage (at_ms);
             CREATE INDEX IF NOT EXISTS usage_principal ON usage (principal, seq);
             CREATE INDEX IF NOT EXISTS usage_task ON usage (task) WHERE task IS NOT NULL;
             CREATE TABLE IF NOT EXISTS drops (
                 minute_ms INTEGER PRIMARY KEY NOT NULL,
                 count INTEGER NOT NULL
             ) WITHOUT ROWID;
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

    /// Export all usage event `(seq, record)` pairs (in `seq ASC` order) and drop buckets
    /// `(minute_ms, count)` (in `minute_ms ASC` order) for `store-move --state`.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read or JSON parse failure.
    #[allow(clippy::type_complexity)]
    pub fn export_all(&self) -> StateResult<(Vec<(i64, Value)>, Vec<(i64, i64)>)> {
        check_blocking(STORE)?;
        if !self.path.exists() {
            return Ok((Vec::new(), Vec::new()));
        }
        let conn = super::open_readonly(STORE, &self.path, self.lock_timeout_ms)?;
        Self::export_from_conn(&conn)
    }

    #[allow(clippy::type_complexity)]
    pub(crate) fn export_from_conn(
        conn: &Connection,
    ) -> StateResult<(Vec<(i64, Value)>, Vec<(i64, i64)>)> {
        let version = super::read_user_version(STORE, conn)?;
        let has_usage = super::table_exists(STORE, conn, "usage")?;
        let has_drops = super::table_exists(STORE, conn, "drops")?;
        match (version, has_usage, has_drops) {
            (0, false, false) => {
                super::ensure_empty_v0(STORE, conn)?;
                return Ok((Vec::new(), Vec::new()));
            }
            (SCHEMA_VERSION, true, true) => {
                super::ensure_exact_schema(
                    STORE,
                    conn,
                    &[
                        (
                            "usage",
                            &[
                                "seq",
                                "id",
                                "at_ms",
                                "principal",
                                "actor",
                                "method",
                                "task",
                                "command",
                                "record",
                            ],
                        ),
                        ("drops", &["minute_ms", "count"]),
                    ],
                    &[],
                )?;
            }
            (0, _, _) | (SCHEMA_VERSION, _, _) => {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "inconsistent usage schema (version {version}, usage={has_usage}, drops={has_drops})"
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
        let mut u_stmt = conn
            .prepare(
                "SELECT seq, id, at_ms, principal, actor, method, task, command, record \
                 FROM usage ORDER BY seq ASC",
            )
            .map_err(|e| map_sql_state(STORE, &e))?;
        struct ExportedUsageRow {
            seq: i64,
            id: String,
            at_ms: i64,
            principal: Option<String>,
            actor: Option<String>,
            method: String,
            task: Option<String>,
            command: Option<String>,
            raw: String,
        }
        let raw_rows = u_stmt
            .query_map([], |row| {
                Ok(ExportedUsageRow {
                    seq: row.get(0)?,
                    id: row.get(1)?,
                    at_ms: row.get(2)?,
                    principal: row.get(3)?,
                    actor: row.get(4)?,
                    method: row.get(5)?,
                    task: row.get(6)?,
                    command: row.get(7)?,
                    raw: row.get(8)?,
                })
            })
            .map_err(|e| map_sql_state(STORE, &e))?;
        let mut records = Vec::new();
        for row in raw_rows {
            let row = row.map_err(|e| map_sql_state(STORE, &e))?;
            let val: Value = serde_json::from_str(&row.raw).map_err(|e| StateError::Corrupt {
                store: STORE,
                message: format!("malformed usage record JSON: {e}"),
            })?;
            // Verify every indexed filter column agrees with the JSON body so moving to
            // PostgreSQL (which indexes from the body) can never change principal/task/time
            // visibility or silently accept tampered rows.
            if text(&val, "id") != Some(row.id.as_str()) {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `id` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if at_ms(&val) != Some(row.at_ms) {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `at_ms` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if text(&val, "principal") != row.principal.as_deref() {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `principal` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if text(&val, "actor") != row.actor.as_deref() {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `actor` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if text(&val, "method") != Some(row.method.as_str()) {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `method` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if text(&val, "task") != row.task.as_deref() {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `task` disagrees with record body",
                        row.seq
                    ),
                });
            }
            if text(&val, "command") != row.command.as_deref() {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "usage row seq {} column `command` disagrees with record body",
                        row.seq
                    ),
                });
            }
            records.push((row.seq, val));
        }
        let mut d_stmt = conn
            .prepare("SELECT minute_ms, count FROM drops ORDER BY minute_ms ASC")
            .map_err(|e| map_sql_state(STORE, &e))?;
        let drops: Vec<(i64, i64)> = d_stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| map_sql_state(STORE, &e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| map_sql_state(STORE, &e))?;
        Ok((records, drops))
    }

    /// Export SQLite's `sqlite_sequence` high-water `seq` for `usage` (falling back to `MAX(seq)`
    /// or `0` if empty/absent) so `store-move --state` preserves previously issued sequence numbers
    /// even after retention has pruned the tail.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    pub fn export_high_water_seq(&self) -> StateResult<i64> {
        check_blocking(STORE)?;
        if !self.path.exists() {
            return Ok(0);
        }
        let conn = super::open_readonly(STORE, &self.path, self.lock_timeout_ms)?;
        Self::export_high_water_seq_from_conn(&conn)
    }

    pub(crate) fn export_high_water_seq_from_conn(conn: &Connection) -> StateResult<i64> {
        let from_seq = if super::table_exists(STORE, conn, "sqlite_sequence")? {
            conn.query_row(
                "SELECT seq FROM sqlite_sequence WHERE name = 'usage'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| map_sql_state(STORE, &e))?
            .unwrap_or(0)
        } else {
            0
        };
        let from_table = if super::table_exists(STORE, conn, "usage")? {
            conn.query_row("SELECT MAX(seq) FROM usage", [], |row| {
                row.get::<_, Option<i64>>(0)
            })
            .map_err(|e| map_sql_state(STORE, &e))?
            .unwrap_or(0)
        } else {
            0
        };
        Ok(from_seq.max(from_table))
    }
}

impl UsageStore for SqliteUsage {
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> StateResult<()> {
        check_blocking(STORE)?;
        self.with(true, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            for record in records {
                let (Some(id), Some(at), Some(method)) =
                    (text(record, "id"), at_ms(record), text(record, "method"))
                else {
                    return Err(StateError::Invalid(
                        "usage record missing required id, valid RFC 3339 at, or method".to_owned(),
                    ));
                };
                let body = serde_json::to_string(record).map_err(|e| state_failed(STORE, e))?;
                tx.execute(
                    // A record whose id is already stored is skipped, as on PostgreSQL (#4539
                    // row 10), so a retried append does not lose the rest of its batch.
                    "INSERT INTO usage (id, at_ms, principal, actor, method, task, command, record)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT (id) DO NOTHING",
                    params![
                        id,
                        at,
                        text(record, "principal"),
                        text(record, "actor"),
                        method,
                        text(record, "task"),
                        text(record, "command"),
                        body,
                    ],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            }
            if dropped > 0 {
                let minute = now_ms.div_euclid(MINUTE_MS) * MINUTE_MS;
                tx.execute(
                    "INSERT INTO drops (minute_ms, count) VALUES (?1, ?2)
                     ON CONFLICT (minute_ms) DO UPDATE SET count = count + excluded.count",
                    params![minute, i64::try_from(dropped).unwrap_or(i64::MAX)],
                )
                .map_err(|e| map_sql_state(STORE, &e))?;
            }
            let purged = purge_in(&tx, keep_from_ms)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            self.settle_log(conn, purged);
            Ok(())
        })
        .map(|_| ())
    }

    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> StateResult<Option<UsageCreation>> {
        check_blocking(STORE)?;
        self.read(|conn| {
            let record: Option<String> = conn
                .query_row(
                    "SELECT record FROM usage
                     WHERE task = ?1 AND principal = ?2 AND actor = ?3 AND method = 'tools/call'
                     ORDER BY seq LIMIT 1",
                    params![task, principal, actor],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| map_sql_state(STORE, &e))?;
            Ok(record
                .and_then(|r| serde_json::from_str::<Value>(&r).ok())
                .map(|r| {
                    (
                        text(&r, "command").map(str::to_owned),
                        text(&r, "space").map(str::to_owned),
                    )
                }))
        })
        .map(Option::flatten)
    }

    fn list(&self, query: &UsageQuery) -> StateResult<UsagePage> {
        check_blocking(STORE)?;
        if query.limit == 0 {
            return Ok(UsagePage::default());
        }
        let principals: Option<Vec<String>> = match (&query.readable, &query.principal) {
            (Readable::All, None) => None,
            (Readable::All, Some(p)) => Some(vec![p.clone()]),
            (Readable::Own(own), None) => Some(own.clone()),
            (Readable::Own(own), Some(p)) => {
                Some(own.iter().filter(|x| *x == p).cloned().collect())
            }
        };
        if principals.as_ref().is_some_and(Vec::is_empty) {
            return Ok(UsagePage::default());
        }
        let page = self.read(|conn| {
            let mut sql = String::from("SELECT seq, record FROM usage WHERE at_ms >= ?1");
            let mut values: Vec<rusqlite::types::Value> = vec![query.keep_from_ms.into()];
            if let Some(since) = query.since_ms {
                values.push(since.into());
                sql.push_str(&format!(" AND at_ms >= ?{}", values.len()));
            }
            if let Some(until) = query.until_ms {
                values.push(until.into());
                sql.push_str(&format!(" AND at_ms < ?{}", values.len()));
            }
            if let Some(before) = query.before {
                values.push(before.into());
                sql.push_str(&format!(" AND seq < ?{}", values.len()));
            }
            if let Some(principals) = &principals {
                let mut marks = Vec::with_capacity(principals.len());
                for p in principals {
                    values.push(p.clone().into());
                    marks.push(format!("?{}", values.len()));
                }
                sql.push_str(&format!(" AND principal IN ({})", marks.join(", ")));
            }
            let wanted = query.limit.saturating_add(1);
            values.push(i64::try_from(wanted).unwrap_or(i64::MAX).into());
            sql.push_str(&format!(" ORDER BY seq DESC LIMIT ?{}", values.len()));
            let mut stmt = conn.prepare(&sql).map_err(|e| map_sql_state(STORE, &e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(values), |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| map_sql_state(STORE, &e))?;
            let mut out = Vec::new();
            for row in rows {
                let (seq, raw) = row.map_err(|e| map_sql_state(STORE, &e))?;
                let record: Value =
                    serde_json::from_str(&raw).map_err(|e| StateError::Corrupt {
                        store: STORE,
                        message: format!("malformed usage record JSON: {e}"),
                    })?;
                out.push((seq, record));
            }
            let more = out.len() > query.limit;
            out.truncate(query.limit);
            Ok(UsagePage { rows: out, more })
        })?;
        Ok(page.unwrap_or_default())
    }

    fn dropped(&self, keep_from_ms: i64) -> StateResult<u64> {
        check_blocking(STORE)?;
        let count = self.read(|conn| {
            conn.query_row(
                "SELECT COALESCE(SUM(count), 0) FROM drops WHERE minute_ms + ?2 > ?1",
                params![keep_from_ms, MINUTE_MS],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|e| map_sql_state(STORE, &e))
        })?;
        Ok(count.map_or(0, |c| u64::try_from(c).unwrap_or(0)))
    }

    fn purge(&self, keep_from_ms: i64) -> StateResult<u64> {
        check_blocking(STORE)?;
        let purged = self.with(false, |conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| map_sql_state(STORE, &e))?;
            let purged = purge_in(&tx, keep_from_ms)?;
            tx.commit().map_err(|e| map_sql_state(STORE, &e))?;
            self.settle_log(conn, purged);
            Ok(purged)
        })?;
        Ok(purged.unwrap_or(0))
    }
}

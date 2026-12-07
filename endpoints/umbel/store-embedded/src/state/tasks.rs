//! Embedded [`TaskStore`] over SQLite (`state/shared/tasks.sqlite3`; phase 5 specification,
//! sections 10.2 and 12.2; phase 6, section 3.1).
//!
//! One table, `tasks4` (schema `user_version` 4): the id, the owner digest every lookup compares
//! and the owner as `task-record.v2` names it, the command, the space AFD validated before the
//! task was made (#3011), the creator's keyed reader-filter digests (`readers`, epic #2497), the
//! status, a phase name, the times, the lease, the result or error, and what asking a person in a
//! task keeps (AFD's `tasks` profile 1.1, D231): whether the handler started, a gated task's
//! validated input, the question, its answer and whether the result is an approval refusal.
//! Version 1's `tasks` may name another space and version 2's `tasks2` carries no reader digests,
//! so opening an older store drops them, failing closed; version 3's `tasks3` rows are whole
//! version 1 records, so they are copied into `tasks4` as tasks that keep no input. All three
//! names stay as empty views that take no write or index (`tasks2` keeping version 2's columns,
//! `content_until_ms` included, which version 2's queries still select, and `tasks3` version 3's):
//! an older process cannot make its table again, and one still holding a connection finds no
//! task. `content_until_ms`, read by nothing since D228 (#2506), is omitted.
//!
//! Every change is read and written in one `BEGIN IMMEDIATE` transaction, which holds the write
//! lock before the row is read, so the change [`TaskRecord::apply`] decides is decided on the row
//! as every process last committed it: two answers to one question record one, and the handler
//! barrier and a cancel are ordered.
//!
//! The file is WAL, `synchronous = FULL` (a task exists on disk before AFD answers), mode 0600 in
//! a 0700 directory, with `secure_delete` on; after a commit that purged rows the write-ahead log
//! is checkpointed and truncated, so a purged result or input is left in neither file. It is
//! opened on first use.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::Value;
use umbel_store::state::{
    DEFAULT_TASK_RETENTION_MS, StateError, StateResult, TaskAccessCheck, TaskClock,
    TaskCreateOutcome, TaskInput, TaskLease, TaskLimits, TaskRecord, TaskRenewal, TaskStatus,
    TaskStore, TaskUpdate, task_lost_result,
};

use super::{check_blocking, map_sql_state, open_patiently, state_failed};
use crate::files::{ensure_dir_private, ensure_file_private};

const STORE: &str = "tasks";
/// The schema version this store writes (`PRAGMA user_version`). Version 3 was the first whose
/// rows record keyed digests of the creator's reader filter (`readers`, epic #2497); version 4,
/// in `tasks4`, keeps what asking a person in a task needs (D231).
const SCHEMA_VERSION: i64 = 4;

/// Version 3's columns, which `tasks4` begins with and the `tasks3` view keeps.
const V3_COLUMNS: &str = "id, owner_key, owner_json, command, space, readers, mutation, status, \
     status_message, created_ms, updated_ms, ttl_ms, expires_ms, poll_ms, cancel_requested, \
     lease_process, lease_until_ms, result, error";

const COLUMNS: &str = "id, owner_key, owner_json, command, space, readers, mutation, status, \
     status_message, created_ms, updated_ms, ttl_ms, expires_ms, poll_ms, cancel_requested, \
     lease_process, lease_until_ms, result, error, handler_started, input_snapshot, question, \
     answer, approval_refusal";

/// The statuses of an unfinished task, which holds a lease.
const UNFINISHED: &str = "('working', 'input_required')";

/// The statuses of a finished task, which a full store may evict.
const FINISHED: &str = "('completed', 'failed', 'cancelled')";

/// The SQLite task store, opened on first use.
pub struct SqliteTasks {
    path: PathBuf,
    lock_timeout_ms: u64,
    connection: Mutex<Option<Connection>>,
    truncation_owed: AtomicBool,
}

impl std::fmt::Debug for SqliteTasks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqliteTasks").finish_non_exhaustive()
    }
}

fn sql(error: &rusqlite::Error) -> StateError {
    map_sql_state(STORE, error)
}

fn to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

/// A JSON object column (`result`, `error`, `owner_json`).
fn object(column: usize, name: &str, text: Option<String>) -> rusqlite::Result<Option<Value>> {
    match text {
        None => Ok(None),
        Some(text) => match serde_json::from_str::<Value>(&text) {
            Ok(value @ Value::Object(_)) => Ok(Some(value)),
            _ => Err(rusqlite::Error::InvalidColumnType(
                column,
                name.into(),
                rusqlite::types::Type::Text,
            )),
        },
    }
}

/// A JSON column holding any value (`input_snapshot`).
fn any_json(column: usize, name: &str, text: Option<String>) -> rusqlite::Result<Option<Value>> {
    text.map(|text| {
        serde_json::from_str::<Value>(&text).map_err(|_| {
            rusqlite::Error::InvalidColumnType(column, name.into(), rusqlite::types::Type::Text)
        })
    })
    .transpose()
}

/// A JSON column decoded as `T` (`question`, `answer`).
fn typed<T: serde::de::DeserializeOwned>(
    column: usize,
    name: &str,
    text: Option<String>,
) -> rusqlite::Result<Option<T>> {
    text.map(|text| {
        serde_json::from_str::<T>(&text).map_err(|_| {
            rusqlite::Error::InvalidColumnType(column, name.into(), rusqlite::types::Type::Text)
        })
    })
    .transpose()
}

/// A JSON array of keyed reader-filter digests (`readers`).
fn readers_list(column: usize, text: String) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str::<Vec<String>>(&text).map_err(|_| {
        rusqlite::Error::InvalidColumnType(column, "readers".into(), rusqlite::types::Type::Text)
    })
}

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRecord> {
    let status: String = row.get(7)?;
    let status = TaskStatus::parse(&status).ok_or_else(|| {
        rusqlite::Error::InvalidColumnType(7, "status".into(), rusqlite::types::Type::Text)
    })?;
    let lease = match (
        row.get::<_, Option<String>>(15)?,
        row.get::<_, Option<i64>>(16)?,
    ) {
        (Some(process), Some(until_ms)) => Some(TaskLease { process, until_ms }),
        _ => None,
    };
    let created_ms: i64 = row.get(9)?;
    let ttl_ms: i64 = row.get(11)?;
    let poll_ms: i64 = row.get(13)?;
    Ok(TaskRecord {
        id: row.get(0)?,
        owner_digest: row.get(1)?,
        owner: object(2, "owner_json", row.get(2)?)?.unwrap_or(Value::Null),
        command: row.get(3)?,
        space: row.get(4)?,
        readers: readers_list(5, row.get(5)?)?,
        mutation: row.get::<_, i64>(6)? != 0,
        status,
        status_message: row.get(8)?,
        created_ms,
        updated_ms: row.get(10)?,
        ttl_ms: u64::try_from(ttl_ms).unwrap_or(1).max(1),
        expires_ms: row.get(12)?,
        poll_interval_ms: u64::try_from(poll_ms).unwrap_or(1).max(1),
        cancel_requested: row.get::<_, i64>(14)? != 0,
        lease,
        result: object(17, "result", row.get(17)?)?,
        error: object(18, "error", row.get(18)?)?,
        input: TaskInput {
            handler_started: row.get::<_, Option<i64>>(19)?.map(|started| started != 0),
            snapshot: any_json(20, "input_snapshot", row.get(20)?)?,
            question: typed(21, "question", row.get(21)?)?,
            answer: typed(22, "answer", row.get(22)?)?,
            approval_refusal: row.get::<_, i64>(23)? != 0,
        },
    })
}

/// Whether `row` has gone at `now_ms`: its retention ended.
fn gone(row: &TaskRecord, now_ms: i64) -> bool {
    now_ms >= row.expires_ms
}

/// After a commit that purged or dropped rows: copy the write-ahead log into the database and
/// truncate it, so purged bytes, which `secure_delete` zeroes in the database, are not left in
/// the log either. Returns `true` when the checkpoint completed without a busy reader and no
/// frames remain in the log; callers track pending truncation and retry on subsequent writes.
fn truncate_log(connection: &Connection) -> bool {
    connection
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        })
        .is_ok_and(|(busy, log)| busy == 0 && log <= 0)
}

/// Purge every row that has gone at `now_ms`; returns how many.
fn purge(transaction: &Transaction<'_>, now_ms: i64) -> StateResult<u64> {
    let removed = transaction
        .execute("DELETE FROM tasks4 WHERE expires_ms <= ?1", params![now_ms])
        .map_err(|error| sql(&error))?;
    Ok(removed as u64)
}

fn read(connection: &Connection, id: &str, owner_key: &str) -> StateResult<Option<TaskRecord>> {
    connection
        .query_row(
            &format!("SELECT {COLUMNS} FROM tasks4 WHERE id = ?1 AND owner_key = ?2"),
            params![id, owner_key],
            read_row,
        )
        .optional()
        .map_err(|error| sql(&error))
}

/// End the unfinished task `id`, whose lease ran out by `now_ms`, as `TASK_LOST`, once: its
/// retention tightens to post-completion retention, never wider than its initial `ttl_ms`, and
/// its question and answer go. A task finished or renewed meanwhile is left as
/// it is.
fn finish_lost(
    connection: &Connection,
    id: &str,
    created_ms: i64,
    ttl_ms: i64,
    mutation: bool,
    now_ms: i64,
) -> StateResult<()> {
    let elapsed = now_ms.saturating_sub(created_ms).max(0);
    let new_ttl_ms = elapsed
        .saturating_add(DEFAULT_TASK_RETENTION_MS)
        .min(ttl_ms)
        .max(1);
    let new_expires_ms = created_ms.saturating_add(new_ttl_ms);
    connection
        .execute(
            &format!(
                "UPDATE tasks4 SET status = 'completed', result = ?1, lease_process = NULL,
                     lease_until_ms = NULL, updated_ms = ?2, ttl_ms = ?3, expires_ms = ?4,
                     status_message = CASE WHEN status = 'input_required' OR question IS NOT NULL
                         THEN NULL ELSE status_message END,
                     question = NULL, answer = NULL, approval_refusal = 0
                 WHERE id = ?5 AND status IN {UNFINISHED} AND lease_until_ms <= ?2"
            ),
            params![
                task_lost_result(mutation).to_string(),
                now_ms,
                new_ttl_ms,
                new_expires_ms,
                id,
            ],
        )
        .map_err(|error| sql(&error))?;
    Ok(())
}

/// Finish every unfinished task whose lease ran out by `now_ms` as `TASK_LOST` ([`finish_lost`]).
fn finish_dead_leases(transaction: &Transaction<'_>, now_ms: i64) -> StateResult<()> {
    let dead = {
        let mut statement = transaction
            .prepare(&format!(
                "SELECT id, created_ms, ttl_ms, mutation FROM tasks4
                 WHERE status IN {UNFINISHED} AND lease_until_ms <= ?1"
            ))
            .map_err(|error| sql(&error))?;
        statement
            .query_map(params![now_ms], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)? != 0,
                ))
            })
            .and_then(Iterator::collect::<rusqlite::Result<Vec<_>>>)
            .map_err(|error| sql(&error))?
    };
    for (id, created_ms, ttl_ms, mutation) in dead {
        finish_lost(transaction, &id, created_ms, ttl_ms, mutation, now_ms)?;
    }
    Ok(())
}

/// Make room for one more task of `owner_key` at `now_ms`, as AFD's own store does: over the
/// owner's limit, drop the owner's oldest finished task; over the total, the oldest finished task
/// of the owner holding the most finished tasks. At either limit, an unfinished task whose lease
/// ran out is finished as `TASK_LOST` first, so only live unfinished tasks in the way refuse it.
///
/// Returns the refusal, if any, and how many rows it dropped: a dropped row's bytes, a gated
/// task's input among them, must leave the write-ahead log as a purged row's do.
fn make_room(
    transaction: &Transaction<'_>,
    owner_key: &str,
    limits: TaskLimits,
    now_ms: i64,
) -> StateResult<(Option<TaskCreateOutcome>, u64)> {
    let per_owner = to_i64(limits.max_per_owner);
    let total_limit = to_i64(limits.max_total);
    let count = |sql_text: &str, args: &[&dyn rusqlite::ToSql]| -> StateResult<i64> {
        transaction
            .query_row(sql_text, args, |row| row.get(0))
            .map_err(|error| sql(&error))
    };
    let dropped = std::cell::Cell::new(0_u64);
    let drop_oldest = |owner: &str| -> StateResult<bool> {
        let removed = transaction
            .execute(
                &format!(
                    "DELETE FROM tasks4 WHERE id IN (SELECT id FROM tasks4
                         WHERE owner_key = ?1 AND status IN {FINISHED}
                         ORDER BY updated_ms, id LIMIT 1)"
                ),
                params![owner],
            )
            .map_err(|error| sql(&error))?;
        dropped.set(dropped.get() + removed as u64);
        Ok(removed == 1)
    };
    let owned = count(
        "SELECT COUNT(*) FROM tasks4 WHERE owner_key = ?1",
        &[&owner_key],
    )?;
    if owned >= per_owner || count("SELECT COUNT(*) FROM tasks4", &[])? >= total_limit {
        finish_dead_leases(transaction, now_ms)?;
    }
    if owned >= per_owner && !drop_oldest(owner_key)? {
        return Ok((Some(TaskCreateOutcome::OwnerLimitReached), dropped.get()));
    }
    let total = count("SELECT COUNT(*) FROM tasks4", &[])?;
    if total >= total_limit {
        let largest: Option<String> = transaction
            .query_row(
                &format!(
                    "SELECT owner_key FROM tasks4 WHERE status IN {FINISHED}
                     GROUP BY owner_key ORDER BY COUNT(*) DESC, owner_key LIMIT 1"
                ),
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| sql(&error))?;
        let made = match largest {
            Some(owner) => drop_oldest(&owner)?,
            None => false,
        };
        if !made {
            return Ok((Some(TaskCreateOutcome::TotalLimitReached), dropped.get()));
        }
    }
    Ok((None, dropped.get()))
}

impl SqliteTasks {
    /// The store at `path`, waiting up to `lock_timeout_ms` for another process's write. Nothing
    /// is opened until the first call.
    #[must_use]
    pub fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            path: path.to_path_buf(),
            lock_timeout_ms,
            connection: Mutex::new(None),
            truncation_owed: AtomicBool::new(false),
        }
    }

    /// Whether a previous purge or migration's WAL truncation is still pending retry.
    #[must_use]
    pub fn truncation_owed(&self) -> bool {
        self.truncation_owed.load(Ordering::SeqCst)
    }

    fn settle_log(&self, connection: &Connection, purged: u64) {
        if purged > 0 || self.truncation_owed.load(Ordering::SeqCst) {
            self.truncation_owed
                .store(!truncate_log(connection), Ordering::SeqCst);
        }
    }

    /// The row `id` whoever owns it, as stored, without purging or settling anything: for the
    /// operator's tools and tests, never for a caller's request.
    ///
    /// # Errors
    /// [`StateError`].
    pub fn read_any_owner(&self, id: &str) -> StateResult<Option<TaskRecord>> {
        self.with(|connection| {
            connection
                .query_row(
                    &format!("SELECT {COLUMNS} FROM tasks4 WHERE id = ?1"),
                    params![id],
                    read_row,
                )
                .optional()
                .map_err(|error| sql(&error))
        })
    }

    fn with<T>(&self, work: impl FnOnce(&mut Connection) -> StateResult<T>) -> StateResult<T> {
        check_blocking(STORE)?;
        let _move_guard = super::acquire_sqlite_write_guard(&self.path, STORE)?;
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
        work(connection)
    }

    fn open(&self) -> StateResult<Connection> {
        let path = &self.path;
        if let Some(dir) = path.parent() {
            ensure_dir_private(dir).map_err(|e| state_failed(STORE, e))?;
        }
        ensure_file_private(path).map_err(|e| state_failed(STORE, e))?;
        let connection = Connection::open(path).map_err(|e| sql(&e))?;
        crate::busy::set_busy_timeout(&connection, Duration::from_millis(self.lock_timeout_ms))
            .map_err(|e| sql(&e))?;
        let mode: String = connection
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(|e| sql(&e))?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(state_failed(
                STORE,
                format!("the store could not enter WAL mode (it reports {mode})"),
            ));
        }
        connection
            .execute_batch(
                "PRAGMA synchronous = FULL;
                 PRAGMA secure_delete = ON;
                 BEGIN IMMEDIATE;
                 CREATE TABLE IF NOT EXISTS tasks4 (
                     id TEXT PRIMARY KEY NOT NULL,
                     owner_key TEXT NOT NULL,
                     owner_json TEXT NOT NULL,
                     command TEXT NOT NULL,
                     space TEXT NOT NULL,
                     readers TEXT NOT NULL,
                     mutation INTEGER NOT NULL,
                     status TEXT NOT NULL,
                     status_message TEXT,
                     created_ms INTEGER NOT NULL,
                     updated_ms INTEGER NOT NULL,
                     ttl_ms INTEGER NOT NULL,
                     expires_ms INTEGER NOT NULL,
                     poll_ms INTEGER NOT NULL,
                     cancel_requested INTEGER NOT NULL DEFAULT 0,
                     lease_process TEXT,
                     lease_until_ms INTEGER,
                     result TEXT,
                     error TEXT,
                     handler_started INTEGER,
                     input_snapshot TEXT,
                     question TEXT,
                     answer TEXT,
                     approval_refusal INTEGER NOT NULL DEFAULT 0
                 ) WITHOUT ROWID;
                 CREATE INDEX IF NOT EXISTS tasks4_owner ON tasks4 (owner_key);
                 CREATE INDEX IF NOT EXISTS tasks4_expires ON tasks4 (expires_ms);",
            )
            .map_err(|e| sql(&e))?;
        // In the same transaction, so two processes opening an older store move its rows once.
        let migrated = (|| -> Result<bool, String> {
            let version: i64 = connection
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .map_err(|error| error.to_string())?;
            if !(0..=SCHEMA_VERSION).contains(&version) {
                return Err(format!(
                    "the store has schema version {version}; this host reads {SCHEMA_VERSION}"
                ));
            }
            // What `tasks`, `tasks2` and `tasks3` are decides, not the version alone: an older
            // host that read an earlier version can set its version after this host migrated,
            // leaving the views under the older version.
            let kind_of = |name: &str| -> Result<Option<String>, String> {
                let kind: Option<String> = connection
                    .query_row(
                        "SELECT type FROM sqlite_master WHERE name = ?1",
                        params![name],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| error.to_string())?;
                if let Some(ref actual) = kind
                    && actual != "table"
                    && actual != "view"
                {
                    return Err(format!(
                        "unexpected sqlite object `{name}` of type {actual}"
                    ));
                }
                Ok(kind)
            };
            let tasks_kind = kind_of("tasks")?;
            let tasks2_kind = kind_of("tasks2")?;
            let tasks3_kind = kind_of("tasks3")?;
            if version == SCHEMA_VERSION
                && tasks_kind.as_deref() == Some("view")
                && tasks2_kind.as_deref() == Some("view")
                && tasks3_kind.as_deref() == Some("view")
            {
                return Ok(false);
            }
            // Version 1's rows recorded an unvalidated space, and version 2's carry no reader
            // digests: none of them is trusted with a reader.
            let dropped_v1 = tasks_kind.as_deref() == Some("table");
            if dropped_v1 {
                connection
                    .execute_batch("DROP TABLE tasks")
                    .map_err(|error| error.to_string())?;
            }
            let dropped_v2 = tasks2_kind.as_deref() == Some("table");
            if dropped_v2 {
                connection
                    .execute_batch("DROP TABLE tasks2")
                    .map_err(|error| error.to_string())?;
            }
            // Version 3's rows are whole: each is copied as a task that keeps no input (asking
            // came with version 4), and its table goes.
            let moved_v3 = tasks3_kind.as_deref() == Some("table");
            if moved_v3 {
                connection
                    .execute_batch(&format!(
                        "INSERT OR IGNORE INTO tasks4 ({V3_COLUMNS})
                         SELECT {V3_COLUMNS} FROM tasks3;
                         DROP TABLE tasks3;"
                    ))
                    .map_err(|error| error.to_string())?;
            }
            // The older names stay as views that read nothing and take no write or index: an
            // older process's own open fails on them (a view takes no index), and one that still
            // holds a connection reads no task and records none. `tasks3` keeps version 3's
            // columns, and `tasks2` version 2's (`content_until_ms` included, which version 2's
            // queries still select).
            connection
                .execute_batch(&format!(
                    "CREATE VIEW IF NOT EXISTS tasks3 AS SELECT {V3_COLUMNS} FROM tasks4 WHERE 0;
                     CREATE VIEW IF NOT EXISTS tasks2 AS
                     SELECT id, owner_key, owner_json, command, space, mutation, status,
                         status_message, created_ms, updated_ms, ttl_ms, expires_ms,
                         expires_ms AS content_until_ms, poll_ms, cancel_requested,
                         lease_process, lease_until_ms, result, error
                     FROM tasks3 WHERE 0;
                     CREATE VIEW IF NOT EXISTS tasks AS SELECT * FROM tasks2 WHERE 0;"
                ))
                .map_err(|error| error.to_string())?;
            connection
                .execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))
                .map_err(|error| error.to_string())?;
            Ok(dropped_v1 || dropped_v2 || moved_v3)
        })();
        let dropped = match migrated {
            Ok(dropped) => dropped,
            Err(error) => {
                let _ = connection.execute_batch("ROLLBACK");
                return Err(state_failed(STORE, error));
            }
        };
        connection.execute_batch("COMMIT").map_err(|e| sql(&e))?;
        if dropped {
            self.settle_log(&connection, 1);
        }
        Ok(connection)
    }
}

/// `row`, just read as the task `id` of `owner_key`, as it stands now: the maintenance a read
/// does, its purge and the end of a lost lease, writes here and only here.
fn settle(
    store: &SqliteTasks,
    connection: &mut Connection,
    row: TaskRecord,
    clock: TaskClock<'_>,
) -> StateResult<Option<TaskRecord>> {
    // Read after the row, so a deadline that passed while it was read is not missed.
    let now = clock();
    if gone(&row, now) {
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| sql(&error))?;
        let purged = purge(&transaction, now)?;
        transaction.commit().map_err(|error| sql(&error))?;
        store.settle_log(connection, purged);
        return Ok(None);
    }
    let until = row.lease.as_ref().map_or(i64::MIN, |lease| lease.until_ms);
    if row.status.is_terminal() || until > now {
        return Ok(Some(row));
    }
    // The lease ran out: its runner's heartbeat stopped, its process dead or the runner hung.
    // Whichever process reads it first, its own included, ends it, once.
    finish_lost(
        connection,
        &row.id,
        row.created_ms,
        to_i64(row.ttl_ms),
        row.mutation,
        now,
    )?;
    // Another process may have finished it before this one took the lock: its row is checked
    // against its deadlines as any other, by the caller's last look at the clock.
    read(connection, &row.id, &row.owner_digest)
}

impl SqliteTasks {
    /// Export all task rows sorted by `id` for `store-move --state`.
    /// Returns empty when the file does not exist yet.
    ///
    /// # Errors
    /// [`StateError`] on SQLite read failure.
    pub fn export_all(&self) -> StateResult<Vec<TaskRecord>> {
        check_blocking(STORE)?;
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let connection = super::open_readonly(STORE, &self.path, self.lock_timeout_ms)?;
        Self::export_from_conn(&connection)
    }

    pub(crate) fn export_from_conn(connection: &Connection) -> StateResult<Vec<TaskRecord>> {
        let version = super::read_user_version(STORE, connection)?;
        let names = |columns: &'static str| -> Vec<&'static str> {
            columns.split(',').map(str::trim).collect()
        };
        // `tasks4` is present (including the mixed-version case where an older host stamped a
        // lower `user_version` after this host migrated): its older names may only be the views
        // `open` leaves, and every column is exported, what asking a person keeps included.
        if (0..=SCHEMA_VERSION).contains(&version)
            && super::table_exists(STORE, connection, "tasks4")?
        {
            super::ensure_exact_schema(
                STORE,
                connection,
                &[("tasks4", names(COLUMNS).as_slice())],
                &["tasks3", "tasks2", "tasks"],
            )?;
            return Self::export_rows(
                connection,
                &format!("SELECT {COLUMNS} FROM tasks4 ORDER BY id ASC"),
            );
        }
        let has_tasks3 = super::table_exists(STORE, connection, "tasks3")?;
        match (version, has_tasks3) {
            (0..=3, true) => {
                // `tasks3` is present and not yet moved into `tasks4` (including the documented
                // mixed-version case where an older host stamped `user_version` 1 or 2 after
                // migration to v3): refuse any unexpected tables/objects (including unmigrated
                // legacy `tasks`/`tasks2` tables) before exporting `tasks3` so cleanup never
                // deletes unverified data. Its rows are tasks that keep no input, as `open`
                // would move them.
                super::ensure_exact_schema(
                    STORE,
                    connection,
                    &[("tasks3", names(V3_COLUMNS).as_slice())],
                    &["tasks2", "tasks"],
                )?;
            }
            (0, false) => {
                super::ensure_empty_v0(STORE, connection)?;
                return Ok(Vec::new());
            }
            (1 | 2, false) => {
                // Pre-v3 task schemas drop legacy rows upon open, ONLY if the database matches
                // the exact recognized legacy `tasks` (v1) or `tasks2` (v2, or v1 rewound over v2)
                // table layout including column types, nullability, PK, and `hidden == 0`, with
                // zero unrelated user objects (Astra B6 / Opus I1).
                const LEGACY_TASKS_DEFS: &[(&str, &str, bool, bool)] = &[
                    ("id", "TEXT", true, true),
                    ("owner_key", "TEXT", true, false),
                    ("owner_json", "TEXT", true, false),
                    ("command", "TEXT", true, false),
                    ("space", "TEXT", true, false),
                    ("mutation", "INTEGER", true, false),
                    ("status", "TEXT", true, false),
                    ("status_message", "TEXT", false, false),
                    ("created_ms", "INTEGER", true, false),
                    ("updated_ms", "INTEGER", true, false),
                    ("ttl_ms", "INTEGER", true, false),
                    ("expires_ms", "INTEGER", true, false),
                    ("content_until_ms", "INTEGER", true, false),
                    ("poll_ms", "INTEGER", true, false),
                    ("cancel_requested", "INTEGER", true, false),
                    ("lease_process", "TEXT", false, false),
                    ("lease_until_ms", "INTEGER", false, false),
                    ("result", "TEXT", false, false),
                    ("error", "TEXT", false, false),
                ];
                let col_names: Vec<&str> = LEGACY_TASKS_DEFS.iter().map(|(n, ..)| *n).collect();
                let has_tasks2 = super::table_exists(STORE, connection, "tasks2")?;
                if has_tasks2 {
                    super::ensure_exact_schema(
                        STORE,
                        connection,
                        &[("tasks2", col_names.as_slice())],
                        &["tasks"],
                    )?;
                    super::ensure_exact_legacy_column_defs(
                        STORE,
                        connection,
                        "tasks2",
                        LEGACY_TASKS_DEFS,
                    )?;
                } else if version == 1 {
                    super::ensure_exact_schema(
                        STORE,
                        connection,
                        &[("tasks", col_names.as_slice())],
                        &[],
                    )?;
                    super::ensure_exact_legacy_column_defs(
                        STORE,
                        connection,
                        "tasks",
                        LEGACY_TASKS_DEFS,
                    )?;
                } else {
                    return Err(StateError::Corrupt {
                        store: STORE,
                        message: format!(
                            "version-{version} tasks database without tasks2 or tasks3 has unrecognized schema"
                        ),
                    });
                }
                return Ok(Vec::new());
            }
            (3 | SCHEMA_VERSION, _) => {
                return Err(StateError::Corrupt {
                    store: STORE,
                    message: format!(
                        "inconsistent tasks schema (version {version}, tasks3={has_tasks3},                          no tasks4)"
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
        Self::export_rows(
            connection,
            &format!("SELECT {V3_COLUMNS}, NULL, NULL, NULL, NULL, 0 FROM tasks3 ORDER BY id ASC"),
        )
    }

    /// Every row `query` selects, in [`COLUMNS`]' order.
    fn export_rows(connection: &Connection, query: &str) -> StateResult<Vec<TaskRecord>> {
        let mut stmt = connection.prepare(query).map_err(|e| sql(&e))?;
        stmt.query_map([], read_row)
            .map_err(|e| sql(&e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| sql(&e))
    }
}

impl TaskStore for SqliteTasks {
    /// This store keeps a gated task's input with every duty [`TaskStore`] names.
    fn keeps_input(&self) -> bool {
        true
    }

    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        let lease = record
            .lease
            .as_ref()
            .ok_or_else(|| StateError::invalid("a new task carries its runner's lease"))?;
        if record.status != TaskStatus::Working {
            return Err(StateError::invalid("a new task is working"));
        }
        if record.input.question.is_some()
            || record.input.answer.is_some()
            || record.input.approval_refusal
        {
            return Err(StateError::invalid(
                "a new task has asked nothing and holds no refusal",
            ));
        }
        let owner_json = serde_json::to_string(&record.owner)
            .map_err(|error| StateError::invalid(format!("the task's owner: {error}")))?;
        let readers_json = serde_json::to_string(&record.readers)
            .map_err(|error| StateError::invalid(format!("the task's readers: {error}")))?;
        let snapshot_json = record
            .input
            .snapshot
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|error| StateError::invalid(format!("the task's input: {error}")))?;
        self.with(|connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| sql(&error))?;
            let purged = purge(&transaction, record.created_ms)?;
            // An id still held is refused before anything makes room, so no task is evicted for
            // it. 128 random bits never collide; a collision is a broken random source.
            if read_any(&transaction, &record.id)? {
                return Err(StateError::Conflict(
                    "the task id is already in use".to_owned(),
                ));
            }
            // The store's own clock, read once the transaction holds the lock: a lease that ran
            // out while this create waited for it frees its slot.
            let (refused, dropped) =
                make_room(&transaction, &record.owner_digest, limits, clock())?;
            if let Some(refused) = refused {
                // A refusal commits nothing: the transaction rolls back with its purge and any
                // row dropped for the other limit.
                return Ok(refused);
            }
            let inserted = transaction
                .execute(
                    "INSERT INTO tasks4 (id, owner_key, owner_json, command, space, readers,
                         mutation, status, status_message, created_ms, updated_ms, ttl_ms,
                         expires_ms, poll_ms, cancel_requested, lease_process, lease_until_ms,
                         result, error, handler_started, input_snapshot, question, answer,
                         approval_refusal)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'working', NULL, ?8, ?8, ?9, ?10, ?11,
                         0, ?12, ?13, NULL, NULL, ?14, ?15, NULL, NULL, 0)
                     ON CONFLICT (id) DO NOTHING",
                    params![
                        record.id,
                        record.owner_digest,
                        owner_json,
                        record.command,
                        record.space,
                        readers_json,
                        i64::from(record.mutation),
                        record.created_ms,
                        to_i64(record.ttl_ms),
                        record.expires_ms,
                        to_i64(record.poll_interval_ms),
                        lease.process,
                        lease.until_ms,
                        record.input.handler_started.map(i64::from),
                        snapshot_json,
                    ],
                )
                .map_err(|error| sql(&error))?;
            if inserted != 1 {
                // 128 random bits never collide; a collision is a broken random source.
                return Err(StateError::Conflict(
                    "the task id is already in use".to_owned(),
                ));
            }
            transaction.commit().map_err(|error| sql(&error))?;
            // Rows dropped to make room leave the log as purged rows do.
            self.settle_log(connection, purged + dropped);
            Ok(TaskCreateOutcome::Created)
        })
    }

    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        self.with(|connection| space_of_row(connection, id, owner_digest))
    }

    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        self.with(|connection| {
            if let Some(allowed) = access_allowed {
                // Decided on the row's space and recorded reader digests alone, before its result
                // is decoded and before any write a read may make, so a task hidden from this
                // caller answers exactly as an unknown id does: no decoding to fail, no purge, no
                // lease's end, no lock to wait for. Malformed authorization metadata is treated
                // identically to an unknown row rather than surfacing a store error that would
                // reveal the row's existence.
                let Some((space, Some(readers))) = access_of_row(connection, id, owner_digest)?
                else {
                    return Ok(None);
                };
                if !allowed(&space, &readers) {
                    return Ok(None);
                }
            }
            let Some(row) = read(connection, id, owner_digest)? else {
                return Ok(None);
            };
            let Some(row) = settle(self, connection, row, clock)? else {
                return Ok(None);
            };
            // The last check before the caller sees it, on the clock read as the row is about to
            // be returned.
            Ok((!gone(&row, clock())).then_some(row))
        })
    }

    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        self.with(|connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| sql(&error))?;
            // Sample `clock` once the SQLite write lock (`BEGIN IMMEDIATE`) is held so tasks that
            // expire while waiting for another writer are purged consistently with PostgreSQL.
            // The change is decided on the row as every process last committed it and on this
            // reading: an answer AFD stamped before a lock wait is refused if the wait carried
            // it past its question's deadline.
            let now_ms = clock();
            let Some(row) = read(&transaction, id, owner_digest)? else {
                return Ok(false);
            };
            let mut changed = row.clone();
            let applied = changed.apply(change, now_ms);
            if applied && changed != row {
                write_row(&transaction, &changed)?;
            }
            let purged = purge(&transaction, now_ms)?;
            transaction.commit().map_err(|error| sql(&error))?;
            self.settle_log(connection, purged);
            Ok(applied)
        })
    }

    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        self.with(|connection| {
            connection
                .execute(
                    &format!(
                        "UPDATE tasks4 SET lease_until_ms = ?1
                         WHERE id = ?2 AND owner_key = ?3 AND status IN {UNFINISHED}
                             AND lease_process = ?4 AND lease_until_ms > ?5
                             AND lease_until_ms - ?5 < ?6"
                    ),
                    params![
                        now_ms.saturating_add(renewal.lease_ms),
                        id,
                        owner_digest,
                        process,
                        now_ms,
                        renewal.below_ms,
                    ],
                )
                .map(|renewed| renewed == 1)
                .map_err(|error| sql(&error))
        })
    }

    fn purge_expired(&self, now_ms: i64) -> StateResult<u64> {
        self.with(|connection| {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| sql(&error))?;
            let removed = purge(&transaction, now_ms)?;
            transaction.commit().map_err(|error| sql(&error))?;
            self.settle_log(connection, removed);
            Ok(removed)
        })
    }
}

/// Write every field a change may make of `row`, the task it was read as.
fn write_row(transaction: &Transaction<'_>, row: &TaskRecord) -> StateResult<()> {
    let json = |value: Option<&Value>| value.map(Value::to_string);
    let question = row
        .input
        .question
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| StateError::invalid(format!("the task's question: {error}")))?;
    let answer = row
        .input
        .answer
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| StateError::invalid(format!("the task's answer: {error}")))?;
    let (lease_process, lease_until_ms) = row.lease.as_ref().map_or((None, None), |lease| {
        (Some(&lease.process), Some(lease.until_ms))
    });
    transaction
        .execute(
            "UPDATE tasks4 SET status = ?1, status_message = ?2, updated_ms = ?3, ttl_ms = ?4,
                 expires_ms = ?5, cancel_requested = ?6, lease_process = ?7,
                 lease_until_ms = ?8, result = ?9, error = ?10, handler_started = ?11,
                 input_snapshot = ?12, question = ?13, answer = ?14, approval_refusal = ?15
             WHERE id = ?16",
            params![
                row.status.as_str(),
                row.status_message,
                row.updated_ms,
                to_i64(row.ttl_ms),
                row.expires_ms,
                i64::from(row.cancel_requested),
                lease_process,
                lease_until_ms,
                json(row.result.as_ref()),
                json(row.error.as_ref()),
                row.input.handler_started.map(i64::from),
                json(row.input.snapshot.as_ref()),
                question,
                answer,
                i64::from(row.input.approval_refusal),
                row.id,
            ],
        )
        .map(drop)
        .map_err(|error| sql(&error))
}

/// Whether any owner's task holds `id`.
fn read_any(connection: &Connection, id: &str) -> StateResult<bool> {
    connection
        .query_row(
            "SELECT 1 FROM tasks4 WHERE id = ?1",
            params![id],
            |_| Ok(()),
        )
        .optional()
        .map(|found| found.is_some())
        .map_err(|error| sql(&error))
}

/// The space recorded on the task `id` of `owner_key`, read alone.
fn space_of_row(connection: &Connection, id: &str, owner_key: &str) -> StateResult<Option<String>> {
    connection
        .query_row(
            "SELECT space FROM tasks4 WHERE id = ?1 AND owner_key = ?2",
            params![id, owner_key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| sql(&error))
}

/// The space and recorded reader digests on the task `id` of `owner_key`, read alone: nothing else
/// of the row is decoded, so a hidden task never reaches a decoding that could fail. A malformed
/// `readers` column returns `Some((space, None))` rather than a store error so caller-facing
/// reads fail closed as an unknown row instead of revealing existence, while genuine database
/// errors still propagate as [`StateError`].
fn access_of_row(
    connection: &Connection,
    id: &str,
    owner_key: &str,
) -> StateResult<Option<(String, Option<Vec<String>>)>> {
    connection
        .query_row(
            "SELECT space, readers FROM tasks4 WHERE id = ?1 AND owner_key = ?2",
            params![id, owner_key],
            |row| {
                let space: String = row.get(0)?;
                let parsed = match row.get_ref(1)? {
                    rusqlite::types::ValueRef::Text(bytes) => {
                        serde_json::from_slice::<Vec<String>>(bytes).ok()
                    }
                    _ => None,
                };
                Ok((space, parsed))
            },
        )
        .optional()
        .map_err(|error| sql(&error))
}

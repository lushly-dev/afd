//! The usage store (phase 5 specification, sections 10.2 and 12.1; D122, owner decision 13):
//! `state/usage/usage.sqlite3`, where every process behind one URL appends its usage events and
//! from which `usage-list` reads them.
//!
//! **What a row holds**: one `usage-event.v1` record, checked against the schema by the writer
//! before it is appended ([`crate::usage`]), beside the columns it is found by: its time, its
//! principal and actor strings, its method, task id and command. Never an input, a result, a
//! token or anything else a request carried: the record has no field for one.
//!
//! **Drops.** A record the host could not write (its queue was full, or the store failed) is
//! counted, and the count is added to `drops`, by the minute, with the next append that succeeds.
//! Only the operator and `usage.readers` read it ([`UsageStore::dropped`]).
//!
//! **Retention.** A row older than `usage.retention_days` is never read, and is purged by the next
//! append or purge of any process: every append purges at most [`PURGE_BATCH`] rows, the writer
//! purges at start and every hour, with `secure_delete` on, and then truncates the write-ahead log
//! (`wal_checkpoint(TRUNCATE)`), so a purged record is left in neither file.
//!
//! The file is WAL, `synchronous = FULL`, mode 0600 in a 0700 `state/usage/`, schema
//! `user_version` 1. A writer opens it on first use; a reader never creates it, so a workspace
//! that never served HTTP has none. A lock wait past `store.lock_timeout_ms` is
//! [`SharedError::Timeout`], any other failure [`SharedError::Failed`].

use std::path::Path;

use serde_json::Value;

use super::SharedError;

/// The store's name in errors and logs (`details.store`).
pub(crate) const STORE: &str = "usage";
/// The most rows one append or purge removes.
pub(crate) const PURGE_BATCH: i64 = 4096;
/// One day in milliseconds.
pub(crate) const DAY_MS: i64 = 86_400_000;

/// Whose records a read may return.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Readable {
    /// Every record (the operator, `usage.readers`).
    All,
    /// Only the records whose principal is one of these (the caller and the legacy principals
    /// it stands for); none when the list is empty.
    Own(Vec<String>),
}

/// One page's question.
#[derive(Debug, Clone)]
pub(crate) struct UsageQuery {
    /// Whose records may be returned.
    pub(crate) readable: Readable,
    /// Only this principal's, within what is readable.
    pub(crate) principal: Option<String>,
    /// Only records at or after this time.
    pub(crate) since_ms: Option<i64>,
    /// Only records before this time.
    pub(crate) until_ms: Option<i64>,
    /// Only records appended before this position (a cursor's).
    pub(crate) before: Option<i64>,
    /// At most this many.
    pub(crate) limit: usize,
    /// Nothing older than this is ever returned (the retention).
    pub(crate) keep_from_ms: i64,
}

/// One page: the records, newest first, each with its position, and whether more follow.
#[derive(Debug, Clone, Default)]
pub(crate) struct UsagePage {
    pub(crate) rows: Vec<(i64, Value)>,
    pub(crate) more: bool,
}

/// The command and space a task's creation recorded.
pub(crate) type Creation = (Option<String>, Option<String>);

/// The usage store (section 10.2). A networked backend for several machines implements the same
/// trait (phase 6).
pub(crate) trait UsageStore: Send + Sync {
    /// Append `records` (each a `usage-event.v1` record) and add `dropped` to the drop count of
    /// the minute of `now_ms`, in one transaction; purge at most [`PURGE_BATCH`] rows older than
    /// `keep_from_ms`.
    ///
    /// # Errors
    /// [`SharedError::Timeout`] when another process held the store past the lock timeout,
    /// [`SharedError::Failed`] otherwise; nothing is appended.
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> Result<(), SharedError>;

    /// The command and space of the `tools/call` by `principal` and `actor` that created task
    /// `task`, if one was recorded: a poll of a task is metered with its task's command.
    ///
    /// # Errors
    /// As [`Self::append`].
    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> Result<Option<Creation>, SharedError>;

    /// One page of the records `query` asks for, newest first. An absent store is an empty one.
    ///
    /// # Errors
    /// As [`Self::append`].
    fn list(&self, query: &UsageQuery) -> Result<UsagePage, SharedError>;

    /// The records dropped since `keep_from_ms`.
    ///
    /// # Errors
    /// As [`Self::append`].
    fn dropped(&self, keep_from_ms: i64) -> Result<u64, SharedError>;

    /// Purge at most [`PURGE_BATCH`] rows older than `keep_from_ms`; returns how many. An absent
    /// store purges nothing and is not created.
    ///
    /// # Errors
    /// As [`Self::append`].
    fn purge(&self, keep_from_ms: i64) -> Result<u64, SharedError>;
}

/// The SQLite usage store: `state/usage/usage.sqlite3`.
#[derive(Debug)]
pub(crate) struct SqliteUsage {
    inner: umbel_store_embedded::state::SqliteUsage,
}

impl SqliteUsage {
    pub(crate) fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            inner: umbel_store_embedded::state::SqliteUsage::new(path, lock_timeout_ms),
        }
    }

    #[cfg(test)]
    fn is_truncation_owed(&self) -> bool {
        self.inner.truncation_owed()
    }
}

impl UsageStore for SqliteUsage {
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> Result<(), SharedError> {
        umbel_store::state::UsageStore::append(&self.inner, records, dropped, now_ms, keep_from_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> Result<Option<Creation>, SharedError> {
        umbel_store::state::UsageStore::creation(&self.inner, task, principal, actor)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn list(&self, query: &UsageQuery) -> Result<UsagePage, SharedError> {
        let converted = umbel_store::state::UsageQuery {
            readable: match &query.readable {
                Readable::All => umbel_store::state::Readable::All,
                Readable::Own(own) => umbel_store::state::Readable::Own(own.clone()),
            },
            principal: query.principal.clone(),
            since_ms: query.since_ms,
            until_ms: query.until_ms,
            before: query.before,
            limit: query.limit,
            keep_from_ms: query.keep_from_ms,
        };
        umbel_store::state::UsageStore::list(&self.inner, &converted)
            .map(|page| UsagePage {
                rows: page.rows,
                more: page.more,
            })
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn dropped(&self, keep_from_ms: i64) -> Result<u64, SharedError> {
        umbel_store::state::UsageStore::dropped(&self.inner, keep_from_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn purge(&self, keep_from_ms: i64) -> Result<u64, SharedError> {
        umbel_store::state::UsageStore::purge(&self.inner, keep_from_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

/// Adapter backing [`UsageStore`] with any [`umbel_store::state::UsageStore`] (e.g.
/// `PgUsageStore` in a `shared` deployment), running off the Tokio async runtime.
pub(crate) struct BackendUsage {
    inner: std::sync::Arc<dyn umbel_store::state::UsageStore>,
}

impl BackendUsage {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    pub(crate) fn new(inner: std::sync::Arc<dyn umbel_store::state::UsageStore>) -> Self {
        Self { inner }
    }
}

impl UsageStore for BackendUsage {
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> Result<(), SharedError> {
        crate::store::run_off_runtime(|| self.inner.append(records, dropped, now_ms, keep_from_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> Result<Option<Creation>, SharedError> {
        crate::store::run_off_runtime(|| self.inner.creation(task, principal, actor))
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn list(&self, query: &UsageQuery) -> Result<UsagePage, SharedError> {
        let converted = umbel_store::state::UsageQuery {
            readable: match &query.readable {
                Readable::All => umbel_store::state::Readable::All,
                Readable::Own(own) => umbel_store::state::Readable::Own(own.clone()),
            },
            principal: query.principal.clone(),
            since_ms: query.since_ms,
            until_ms: query.until_ms,
            before: query.before,
            limit: query.limit,
            keep_from_ms: query.keep_from_ms,
        };
        crate::store::run_off_runtime(|| self.inner.list(&converted))
            .map(|page| UsagePage {
                rows: page.rows,
                more: page.more,
            })
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn dropped(&self, keep_from_ms: i64) -> Result<u64, SharedError> {
        crate::store::run_off_runtime(|| self.inner.dropped(keep_from_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn purge(&self, keep_from_ms: i64) -> Result<u64, SharedError> {
        crate::store::run_off_runtime(|| self.inner.purge(keep_from_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    /// One minute, the drop counts' bucket.
    const MINUTE_MS: i64 = 60_000;

    fn at_ms(record: &Value) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(record.get("at")?.as_str()?)
            .ok()
            .map(|at| at.timestamp_millis())
    }

    fn store(dir: &Path) -> SqliteUsage {
        SqliteUsage::new(&dir.join("usage").join("usage.sqlite3"), 1_000)
    }

    fn record(id: &str, at: &str, principal: Option<&str>) -> Value {
        json!({
            "version": 1, "id": id, "at": at, "trace": null,
            "principal": principal, "actor": principal, "namespace": null,
            "transport": "http", "method": "tools/call", "tool": "workspace-show",
            "command": "workspace-show", "space": null, "outcome": "ok",
            "bytesIn": 1, "bytesOut": 2, "durationMs": 3, "task": null,
        })
    }

    const T0: &str = "2026-11-03T10:00:00.000Z";
    const T0_MS: i64 = 1_793_700_000_000;

    fn all(limit: usize) -> UsageQuery {
        UsageQuery {
            readable: Readable::All,
            principal: None,
            since_ms: None,
            until_ms: None,
            before: None,
            limit,
            keep_from_ms: 0,
        }
    }

    #[test]
    fn a_reader_never_creates_the_store() {
        let dir = tempfile::tempdir().unwrap();
        let usage = store(dir.path());
        assert!(usage.list(&all(10)).unwrap().rows.is_empty());
        assert_eq!(usage.dropped(0).unwrap(), 0);
        assert_eq!(usage.purge(i64::MAX).unwrap(), 0);
        assert_eq!(usage.creation("t", "p", "a").unwrap(), None);
        assert!(!dir.path().join("usage").exists());
    }

    #[test]
    fn records_read_back_newest_first_and_only_the_readable_ones() {
        let dir = tempfile::tempdir().unwrap();
        let usage = store(dir.path());
        assert_eq!(at_ms(&record("u-a", T0, None)), Some(T0_MS));
        usage
            .append(
                &[
                    record("u-1", T0, Some("human:ada")),
                    record("u-2", T0, Some("human:bo")),
                    record("u-3", T0, Some("human:ada")),
                ],
                0,
                T0_MS,
                0,
            )
            .unwrap();
        let ids = |page: UsagePage| -> Vec<String> {
            page.rows
                .iter()
                .map(|(_, r)| r["id"].as_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(ids(usage.list(&all(10)).unwrap()), ["u-3", "u-2", "u-1"]);
        let own = UsageQuery {
            readable: Readable::Own(vec!["human:ada".into()]),
            ..all(1)
        };
        let first = usage.list(&own).unwrap();
        assert!(first.more);
        let before = first.rows[0].0;
        assert_eq!(ids(first), ["u-3"]);
        let second = usage
            .list(&UsageQuery {
                before: Some(before),
                ..own.clone()
            })
            .unwrap();
        assert!(!second.more);
        assert_eq!(ids(second), ["u-1"]);
        // A filter naming someone the reader may not read finds nothing, as one naming no one.
        let other = UsageQuery {
            principal: Some("human:bo".into()),
            ..own.clone()
        };
        assert!(usage.list(&other).unwrap().rows.is_empty());
        let none = UsageQuery {
            readable: Readable::Own(Vec::new()),
            ..all(10)
        };
        assert!(usage.list(&none).unwrap().rows.is_empty());
    }

    #[test]
    fn retention_hides_then_purges_from_the_database_and_its_log() {
        let dir = tempfile::tempdir().unwrap();
        let usage = store(dir.path());
        let canary = "human:corp/canary-principal";
        usage
            .append(&[record("u-old", T0, Some(canary))], 3, T0_MS, 0)
            .unwrap();
        let file = dir.path().join("usage").join("usage.sqlite3");
        let read = |name: &str| std::fs::read(file.with_file_name(name)).unwrap_or_default();
        let held = |bytes: &[u8]| String::from_utf8_lossy(bytes).contains(canary);
        assert!(held(&read("usage.sqlite3")) || held(&read("usage.sqlite3-wal")));
        assert_eq!(usage.dropped(0).unwrap(), 3);
        // Past retention it is never read, even before a purge.
        let later = UsageQuery {
            keep_from_ms: T0_MS + 1,
            ..all(10)
        };
        assert!(usage.list(&later).unwrap().rows.is_empty());
        assert_eq!(usage.dropped(T0_MS + MINUTE_MS).unwrap(), 0);
        assert_eq!(usage.purge(T0_MS + MINUTE_MS).unwrap(), 2);
        assert!(usage.list(&all(10)).unwrap().rows.is_empty());
        assert!(!held(&read("usage.sqlite3")), "the database");
        assert!(!held(&read("usage.sqlite3-wal")), "the log");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir.path().join("usage")), 0o700);
            assert_eq!(mode(&file), 0o600);
        }
    }

    #[test]
    fn a_truncation_a_reader_held_up_is_finished_by_the_next_write() {
        let dir = tempfile::tempdir().unwrap();
        let usage = SqliteUsage::new(&dir.path().join("usage").join("usage.sqlite3"), 50);
        let canary = "human:corp/canary-held";
        usage
            .append(&[record("u-old", T0, Some(canary))], 0, T0_MS, 0)
            .unwrap();
        let file = dir.path().join("usage").join("usage.sqlite3");
        let held = || {
            ["usage.sqlite3", "usage.sqlite3-wal"].iter().any(|name| {
                String::from_utf8_lossy(
                    &std::fs::read(file.with_file_name(name)).unwrap_or_default(),
                )
                .contains(canary)
            })
        };
        // Another process reads from a snapshot taken before the purge.
        let reader = rusqlite::Connection::open(&file).unwrap();
        reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM usage;")
            .unwrap();
        assert_eq!(usage.purge(T0_MS + 1).unwrap(), 1);
        assert!(held(), "the reader's snapshot keeps the log");
        assert!(usage.is_truncation_owed());
        reader.execute_batch("COMMIT").unwrap();
        drop(reader);
        // A later write with nothing to purge still finishes the truncation.
        usage
            .append(&[record("u-new", T0, Some("human:ada"))], 0, T0_MS + 2, 0)
            .unwrap();
        assert!(!held(), "a purged record left in the database or its log");
        assert!(!usage.is_truncation_owed());
    }

    #[test]
    fn a_writer_never_recreates_a_workspace_that_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let usage = SqliteUsage::new(&state.join("usage").join("usage.sqlite3"), 50);
        assert!(matches!(
            usage.append(&[record("u-1", T0, None)], 0, T0_MS, 0),
            Err(SharedError::Failed { .. })
        ));
        assert!(!state.exists(), "the state directory was made");
        std::fs::create_dir(&state).unwrap();
        usage
            .append(&[record("u-1", T0, None)], 0, T0_MS, 0)
            .unwrap();
        assert!(state.join("usage").is_dir());
    }

    #[test]
    fn a_task_s_creation_is_found_for_its_own_principal_and_actor_only() {
        let dir = tempfile::tempdir().unwrap();
        let usage = store(dir.path());
        let mut created = record("u-c", T0, Some("human:ada"));
        created["task"] = json!("abcdefghijklmnopqrstuvwxyz");
        created["command"] = json!("job-wait");
        created["space"] = json!("main");
        usage.append(&[created], 0, T0_MS, 0).unwrap();
        let task = "abcdefghijklmnopqrstuvwxyz";
        assert_eq!(
            usage.creation(task, "human:ada", "human:ada").unwrap(),
            Some((Some("job-wait".into()), Some("main".into())))
        );
        assert_eq!(usage.creation(task, "human:bo", "human:ada").unwrap(), None);
        assert_eq!(usage.creation(task, "human:ada", "agent:x").unwrap(), None);
    }

    #[test]
    fn a_held_store_times_out_and_appends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage").join("usage.sqlite3");
        let quick = SqliteUsage::new(&path, 50);
        quick.append(&[], 0, T0_MS, 0).unwrap();
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(
            quick
                .append(&[record("u-1", T0, None)], 0, T0_MS, 0)
                .unwrap_err(),
            SharedError::Timeout { store: STORE }
        );
        holder.execute_batch("ROLLBACK").unwrap();
        assert!(quick.list(&all(10)).unwrap().rows.is_empty());
    }

    #[test]
    fn a_read_never_waits_on_another_process_s_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage").join("usage.sqlite3");
        let writer = SqliteUsage::new(&path, 50);
        writer
            .append(&[record("u-1", T0, Some("human:ada"))], 2, T0_MS, 0)
            .unwrap();
        // Another process holds the write lock; a reader that opens now still answers at once,
        // so neither its time nor its failure says that someone else is writing.
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        let reader = SqliteUsage::new(&path, 50);
        assert_eq!(reader.list(&all(10)).unwrap().rows.len(), 1);
        assert_eq!(reader.dropped(0).unwrap(), 2);
        assert_eq!(reader.creation("t", "p", "a").unwrap(), None);
        holder.execute_batch("ROLLBACK").unwrap();
    }
}

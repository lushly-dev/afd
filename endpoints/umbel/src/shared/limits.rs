//! The limit counters (phase 5 specification, section 11; D128), shared by every process behind
//! one URL in `state/shared/limits.sqlite3` (section 10.2).
//!
//! A limit of `n` per window admits at most `n` requests for one key in **any** window-long
//! interval: every admitted request is one row stamped with its time, and a request is admitted
//! only while fewer than `n` rows of its key fall within the window ending now. A refused request
//! writes nothing, so a caller over its limit cannot grow the store. Rows hold a key and two
//! times: no content, no token and no identity beyond the key's own text (for the IP limit, an
//! address). Every write purges at most 64 rows whose window has passed.
//!
//! The check and the insert are one `BEGIN IMMEDIATE` transaction, so two processes cannot both
//! admit the last request of a window. [`LimitStore::hit_all`] decides several requests in one
//! such transaction, each in turn as [`LimitStore::hit`] would, so one process's waiting requests
//! share a commit (D216).
//!
//! **Byte counters** (schema version 2, phase 5 step 3) hold `read_bytes_per_minute`: one row per
//! call with the bytes of its result, checked before the next call of the key on the bytes already
//! counted in the window, so a call's own result is never withheld after it ran.

use std::path::Path;

use super::SharedError;
use crate::workspace::WorkspaceError;

/// The store's name in errors and logs (`details.store`).
const STORE: &str = "limits";

/// What a limit decided for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Admission {
    /// Under the limit: the request was counted.
    Allowed,
    /// At the limit: nothing was counted. A request at `retry_after_ms` from now is the earliest
    /// that the window can admit.
    Refused {
        /// Milliseconds until the oldest counted request that holds the key at its limit leaves
        /// the window; at least 1.
        retry_after_ms: i64,
    },
}

/// The limit counters' store (section 10.2). A networked backend for several machines implements
/// the same trait (phase 6).
pub(crate) trait LimitStore: Send + Sync {
    /// Count one request against `key` at `now_ms` when fewer than `limit` requests of `key` were
    /// counted in the `window_ms` before it, atomically across every process sharing the store.
    ///
    /// # Errors
    /// [`SharedError::Timeout`] when another process held the store past the lock timeout,
    /// [`SharedError::Failed`] when the store cannot be read or written. The caller fails closed.
    fn hit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError>;

    /// [`Self::hit`] for each of `hits` (a key and its `now_ms`), in order, each seeing the ones
    /// before it, and one answer for each in the same order. The SQLite store makes them one
    /// transaction, so a failure answers every one with it and counts none.
    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<Result<Admission, SharedError>> {
        hits.iter()
            .map(|(key, now_ms)| self.hit(key, limit, window_ms, *now_ms))
            .collect()
    }

    /// Whether `key` may make another call at `now_ms`: refused once the bytes counted for it in
    /// the `window_ms` before reach `limit`, until enough of them leave the window. Counts nothing.
    ///
    /// # Errors
    /// As [`Self::hit`].
    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError>;

    /// Count `bytes` against `key` at `now_ms`, for `window_ms`.
    ///
    /// # Errors
    /// As [`Self::hit`].
    fn bytes_add(
        &self,
        key: &str,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<(), SharedError>;
}

#[derive(Debug)]
pub(crate) struct SqliteLimits {
    inner: umbel_store_embedded::state::SqliteLimits,
}

impl SqliteLimits {
    pub(crate) fn open(path: &Path, lock_timeout_ms: u64) -> Result<Self, WorkspaceError> {
        Self::open_state(path, lock_timeout_ms)
            .map_err(|error| WorkspaceError::unwritable(path, error))
    }

    pub(crate) fn open_shared(path: &Path, lock_timeout_ms: u64) -> Result<Self, SharedError> {
        Self::open_state(path, lock_timeout_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn open_state(
        path: &Path,
        lock_timeout_ms: u64,
    ) -> Result<Self, umbel_store::state::StateError> {
        let inner = crate::store::run_off_runtime(|| {
            umbel_store_embedded::state::SqliteLimits::open(path, lock_timeout_ms)
        })?;
        Ok(Self { inner })
    }
}

fn map_admission(admission: umbel_store::state::Admission) -> Admission {
    match admission {
        umbel_store::state::Admission::Allowed => Admission::Allowed,
        umbel_store::state::Admission::Refused { retry_after_ms } => {
            Admission::Refused { retry_after_ms }
        }
    }
}

impl LimitStore for SqliteLimits {
    fn hit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError> {
        umbel_store::state::LimitStore::hit(&self.inner, key, limit, window_ms, now_ms)
            .map(map_admission)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<Result<Admission, SharedError>> {
        umbel_store::state::LimitStore::hit_all(&self.inner, hits, limit, window_ms)
            .into_iter()
            .map(|res| {
                res.map(map_admission)
                    .map_err(|error| super::from_state_error(STORE, error))
            })
            .collect()
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError> {
        umbel_store::state::LimitStore::bytes_admit(&self.inner, key, limit, window_ms, now_ms)
            .map(map_admission)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn bytes_add(
        &self,
        key: &str,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<(), SharedError> {
        umbel_store::state::LimitStore::bytes_add(&self.inner, key, bytes, window_ms, now_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

/// Adapter backing [`LimitStore`] with any [`umbel_store::state::LimitStore`] (e.g.
/// `PgLimitStore` in a `shared` deployment), running off the Tokio async runtime.
pub(crate) struct BackendLimits {
    inner: std::sync::Arc<dyn umbel_store::state::LimitStore>,
}

impl BackendLimits {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    pub(crate) fn new(inner: std::sync::Arc<dyn umbel_store::state::LimitStore>) -> Self {
        Self { inner }
    }
}

impl LimitStore for BackendLimits {
    fn hit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError> {
        crate::store::run_off_runtime(|| self.inner.hit(key, limit, window_ms, now_ms))
            .map(map_admission)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<Result<Admission, SharedError>> {
        crate::store::run_off_runtime(|| self.inner.hit_all(hits, limit, window_ms))
            .into_iter()
            .map(|res| {
                res.map(map_admission)
                    .map_err(|error| super::from_state_error(STORE, error))
            })
            .collect()
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<Admission, SharedError> {
        crate::store::run_off_runtime(|| self.inner.bytes_admit(key, limit, window_ms, now_ms))
            .map(map_admission)
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn bytes_add(
        &self,
        key: &str,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> Result<(), SharedError> {
        crate::store::run_off_runtime(|| self.inner.bytes_add(key, bytes, window_ms, now_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use rusqlite::Connection;

    /// The schema version of `limits.sqlite3`, as the embedded store writes it.
    const SCHEMA_VERSION: i64 = 2;
    /// The most expired rows one write purges, as the embedded store does.
    const PURGE_BATCH: i64 = 64;

    const MINUTE: i64 = 60_000;

    fn store(dir: &Path) -> SqliteLimits {
        SqliteLimits::open(&dir.join("shared").join("limits.sqlite3"), 1_000).unwrap()
    }

    #[test]
    fn a_key_gets_its_limit_in_any_window_and_no_more() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        for at in [0, 10_000, 20_000] {
            assert_eq!(limits.hit("a", 3, MINUTE, at).unwrap(), Admission::Allowed);
        }
        // The fourth within the minute is refused until the first leaves the window.
        assert_eq!(
            limits.hit("a", 3, MINUTE, 30_000).unwrap(),
            Admission::Refused {
                retry_after_ms: 30_000
            }
        );
        // Another key is counted on its own.
        assert_eq!(
            limits.hit("b", 3, MINUTE, 30_000).unwrap(),
            Admission::Allowed
        );
        // At exactly a minute after the first, it has left: one more is admitted, and the
        // sliding window holds the limit across what a fixed window would split.
        assert_eq!(
            limits.hit("a", 3, MINUTE, MINUTE).unwrap(),
            Admission::Allowed
        );
        assert_eq!(
            limits.hit("a", 3, MINUTE, MINUTE + 1).unwrap(),
            Admission::Refused {
                retry_after_ms: 9_999
            }
        );
    }

    #[test]
    fn a_batch_decides_in_order_each_request_seeing_the_ones_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        let decided = limits.hit_all(
            &[("a", 0), ("b", 1), ("a", 2), ("a", 3), ("a", 4)],
            2,
            MINUTE,
        );
        assert_eq!(
            decided,
            vec![
                Ok(Admission::Allowed),
                Ok(Admission::Allowed),
                Ok(Admission::Allowed),
                // The third of `a` in the window: the first leaves it a minute after 0.
                Ok(Admission::Refused {
                    retry_after_ms: MINUTE - 3
                }),
                Ok(Admission::Refused {
                    retry_after_ms: MINUTE - 4
                }),
            ]
        );
        // The batch counted what it admitted and nothing it refused, as single hits would have.
        let rows: i64 =
            rusqlite::Connection::open(dir.path().join("shared").join("limits.sqlite3"))
                .unwrap()
                .query_row("SELECT COUNT(*) FROM hits", [], |row| row.get(0))
                .unwrap();
        assert_eq!(rows, 3);
        // A batch that cannot take the store answers each request with the failure and counts
        // none of them.
        let path = dir.path().join("shared").join("limits.sqlite3");
        let quick = SqliteLimits::open(&path, 50).unwrap();
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(
            quick.hit_all(&[("c", 5), ("d", 6)], 2, MINUTE),
            vec![Err(SharedError::Timeout { store: "limits" }); 2]
        );
        holder.execute_batch("ROLLBACK").unwrap();
        assert_eq!(
            quick.hit_all(&[("c", 7)], 2, MINUTE),
            vec![Ok(Admission::Allowed)]
        );
    }

    #[test]
    fn a_refused_request_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        assert_eq!(limits.hit("a", 1, MINUTE, 0).unwrap(), Admission::Allowed);
        for at in 1..50 {
            assert!(matches!(
                limits.hit("a", 1, MINUTE, at).unwrap(),
                Admission::Refused { .. }
            ));
        }
        let rows: i64 =
            rusqlite::Connection::open(dir.path().join("shared").join("limits.sqlite3"))
                .unwrap()
                .query_row("SELECT COUNT(*) FROM hits", [], |row| row.get(0))
                .unwrap();
        assert_eq!(rows, 1);
    }

    #[test]
    fn a_lowered_limit_waits_for_enough_rows_to_leave() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        for at in 0..4 {
            assert_eq!(limits.hit("a", 4, MINUTE, at).unwrap(), Admission::Allowed);
        }
        // Four counted under a limit of two: three must leave, so the third oldest decides.
        assert_eq!(
            limits.hit("a", 2, MINUTE, 10).unwrap(),
            Admission::Refused {
                retry_after_ms: MINUTE + 2 - 10
            }
        );
    }

    #[test]
    fn expired_rows_are_purged_by_later_writes() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        for at in 0..100 {
            limits.hit(&format!("k{at}"), 1, MINUTE, at).unwrap();
        }
        limits.hit("late", 1, MINUTE, 10 * MINUTE).unwrap();
        let rows: i64 =
            rusqlite::Connection::open(dir.path().join("shared").join("limits.sqlite3"))
                .unwrap()
                .query_row("SELECT COUNT(*) FROM hits", [], |row| row.get(0))
                .unwrap();
        assert_eq!(rows, 101 - PURGE_BATCH);
    }

    #[test]
    fn two_handles_share_one_count_and_the_file_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let first = store(dir.path());
        let second = store(dir.path());
        assert_eq!(first.hit("a", 2, MINUTE, 0).unwrap(), Admission::Allowed);
        assert_eq!(second.hit("a", 2, MINUTE, 1).unwrap(), Admission::Allowed);
        assert!(matches!(
            first.hit("a", 2, MINUTE, 2).unwrap(),
            Admission::Refused { .. }
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.path().join("shared");
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            let mode = std::fs::metadata(path.join("limits.sqlite3"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_reopened_store_narrows_wide_permissions_and_drops_expired_rows() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        let path = shared.join("limits.sqlite3");
        drop(SqliteLimits::open(&path, 50).unwrap());
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let limits = SqliteLimits::open(&path, 50).unwrap();
        // A row from long ago, and one whose window is still open.
        limits.hit("old", 5, MINUTE, 0).unwrap();
        limits.hit("now", 5, MINUTE, i64::MAX / 2).unwrap();
        drop(limits);
        let _limits = SqliteLimits::open(&path, 50).unwrap();
        let keys: Vec<String> = {
            let connection = rusqlite::Connection::open(&path).unwrap();
            let mut statement = connection.prepare("SELECT key FROM hits").unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .map(Result::unwrap)
                .collect()
        };
        assert_eq!(keys, ["now"]);
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&shared), mode(&path)), (0o700, 0o600));
    }

    #[test]
    fn a_held_store_times_out_as_retryable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared").join("limits.sqlite3");
        let quick = SqliteLimits::open(&path, 50).unwrap();
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(
            quick.hit("a", 1, MINUTE, 0).unwrap_err(),
            SharedError::Timeout { store: "limits" }
        );
        assert_eq!(
            SqliteLimits::open_shared(&path, 50).unwrap_err(),
            SharedError::Timeout { store: "limits" }
        );
        holder.execute_batch("ROLLBACK").unwrap();
        assert!(SqliteLimits::open_shared(&path, 50).is_ok());
        assert_eq!(quick.hit("a", 1, MINUTE, 0).unwrap(), Admission::Allowed);
    }

    #[test]
    fn byte_counters_refuse_once_the_window_holds_the_limit_and_admit_as_bytes_leave() {
        let dir = tempfile::tempdir().unwrap();
        let limits = store(dir.path());
        assert_eq!(
            limits.bytes_admit("p", 100, MINUTE, 0).unwrap(),
            Admission::Allowed
        );
        limits.bytes_add("p", 60, MINUTE, 0).unwrap();
        assert_eq!(
            limits.bytes_admit("p", 100, MINUTE, 1).unwrap(),
            Admission::Allowed
        );
        // The call that crosses the limit is not withheld: it was admitted before it ran.
        limits.bytes_add("p", 70, MINUTE, 10_000).unwrap();
        // 130 counted: the 60 must leave before fewer than 100 remain.
        assert_eq!(
            limits.bytes_admit("p", 100, MINUTE, 20_000).unwrap(),
            Admission::Refused {
                retry_after_ms: MINUTE - 20_000
            }
        );
        assert_eq!(
            limits.bytes_admit("q", 100, MINUTE, 20_000).unwrap(),
            Admission::Allowed
        );
        assert_eq!(
            limits.bytes_admit("p", 100, MINUTE, MINUTE).unwrap(),
            Admission::Allowed
        );
        // A second handle (another process) sees the same bytes.
        let other = store(dir.path());
        other.bytes_add("p", 200, MINUTE, MINUTE).unwrap();
        assert!(matches!(
            limits.bytes_admit("p", 100, MINUTE, MINUTE + 1).unwrap(),
            Admission::Refused { .. }
        ));
    }

    #[test]
    fn a_version_1_store_is_upgraded_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared").join("limits.sqlite3");
        drop(SqliteLimits::open(&path, 50).unwrap());
        {
            let connection = Connection::open(&path).unwrap();
            connection
                .execute_batch("DROP TABLE bytes; PRAGMA user_version = 1")
                .unwrap();
        }
        let limits = SqliteLimits::open(&path, 50).unwrap();
        limits.bytes_add("p", 1, MINUTE, 0).unwrap();
        let version: i64 = rusqlite::Connection::open(&path)
            .unwrap()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn an_unknown_schema_version_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared").join("limits.sqlite3");
        drop(SqliteLimits::open(&path, 50).unwrap());
        Connection::open(&path)
            .unwrap()
            .execute_batch("PRAGMA user_version = 9")
            .unwrap();
        let error = SqliteLimits::open(&path, 50).unwrap_err();
        assert_eq!(error.code(), "WORKSPACE_STATE_UNWRITABLE");
    }
}

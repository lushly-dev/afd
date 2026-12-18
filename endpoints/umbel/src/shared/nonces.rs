//! The shared nonce store (phase 5 specification, section 10.2; D126):
//! `state/shared/nonces.sqlite3`, where every process behind one URL spends a single-use value
//! exactly once.
//!
//! What spends here, each under its own key prefix so no two uses collide:
//!
//! - AFD's approval middleware (`afd:`): an approval token's nonce, as AFD draws it, and relay
//!   evidence's `relay:<decisionId>` (step 0d), through [`SharedApprovalNonces`], in hosted modes;
//! - the gateway's assertion `jti`s (`gateway:<jti>`, phase 5 step 4) and the person page's spent
//!   decisions (`person:<id>`, step 5), through [`NonceStore`] directly.
//!
//! `consume` is `INSERT ... ON CONFLICT DO NOTHING` and succeeds only when that inserted a row
//! (`changes() == 1`), in one `BEGIN IMMEDIATE` transaction, so of any number of concurrent
//! spends of one key, in any processes sharing the file, exactly one succeeds. A row holds the key
//! and two times, never content or an identity. A row is kept until its expiry, at least until
//! the spend, and at most [`MAX_KEEP_MS`] ahead; a spent key stays spent while its row exists, and
//! every write purges at most 64 rows whose expiry has passed. The file is WAL, mode 0600 in a
//! 0700 `state/shared/`, `secure_delete` on, schema `user_version` 1.
//!
//! The store is opened on first use, so a workspace that never spends a value never creates it.
//! Any failure, a lock wait past `store.lock_timeout_ms` included, fails closed: the value is not
//! spent and the call that presented it is refused, with `WORKSPACE_SHARED_TIMEOUT` (retryable,
//! `details.store`) or `INTERNAL_ERROR` (retryable) rather than as a spent value
//! ([`spend_failures`]).

use std::path::Path;

use super::SharedError;

/// The store's name in errors and logs (`details.store`).
const STORE: &str = "nonces";

/// The shared nonce store (section 10.2). A networked backend for several machines implements
/// the same trait (phase 6).
pub(crate) trait NonceStore: Send + Sync {
    /// Spend `key` at `now_ms`, keeping it until `expires_ms`. `Ok(true)` for the one spend that
    /// recorded it; `Ok(false)` when it was already spent (or is empty, or longer than
    /// [`MAX_KEY_BYTES`]).
    ///
    /// # Errors
    /// [`SharedError::Timeout`] when another process held the store past the lock timeout,
    /// [`SharedError::Failed`] when it cannot be opened, read or written. The caller fails closed.
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> Result<bool, SharedError>;

    /// Spend `key` only if `valid_until_ms` has not already passed on the store's authoritative
    /// clock (PostgreSQL `clock_timestamp()` in shared deployments, `now_ms` locally), keeping
    /// the spent row until `keep_until_ms` (Astra B4).
    fn consume_before(
        &self,
        key: &str,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SharedError> {
        if valid_until_ms <= now_ms {
            return Ok(false);
        }
        self.consume(key, keep_until_ms, now_ms)
    }

    /// Spend `key` only if `expires_ms` has not already passed on the store's authoritative clock
    /// (PostgreSQL `clock_timestamp()` in shared deployments, `now_ms` locally; Astra B3).
    fn consume_unexpired(
        &self,
        key: &str,
        expires_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SharedError> {
        self.consume_before(key, expires_ms, expires_ms, now_ms)
    }
}

/// The SQLite nonce store: `state/shared/nonces.sqlite3`, opened on first use.
#[derive(Debug)]
pub(crate) struct SqliteNonces {
    inner: umbel_store_embedded::state::SqliteNonces,
}

impl SqliteNonces {
    /// The store at `path`, waiting up to `lock_timeout_ms` for another process's write. Nothing
    /// is opened until the first spend.
    pub(crate) fn new(path: &Path, lock_timeout_ms: u64) -> Self {
        Self {
            inner: umbel_store_embedded::state::SqliteNonces::new(path, lock_timeout_ms),
        }
    }
}

impl NonceStore for SqliteNonces {
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> Result<bool, SharedError> {
        umbel_store::state::NonceStore::consume(&self.inner, key, expires_ms, now_ms)
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

/// Adapter backing [`NonceStore`] with any [`umbel_store::state::NonceStore`] (e.g.
/// `PgNonceStore` in a `shared` deployment), always running off the Tokio async runtime.
pub(crate) struct BackendNonces {
    inner: std::sync::Arc<dyn umbel_store::state::NonceStore>,
}

impl BackendNonces {
    #[cfg_attr(not(feature = "store-postgres"), allow(dead_code))]
    pub(crate) fn new(inner: std::sync::Arc<dyn umbel_store::state::NonceStore>) -> Self {
        Self { inner }
    }
}

impl NonceStore for BackendNonces {
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> Result<bool, SharedError> {
        crate::store::run_off_runtime(|| self.inner.consume(key, expires_ms, now_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }

    fn consume_before(
        &self,
        key: &str,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SharedError> {
        crate::store::run_off_runtime(|| {
            self.inner
                .consume_before(key, valid_until_ms, keep_until_ms, now_ms)
        })
        .map_err(|error| super::from_state_error(STORE, error))
    }

    fn consume_unexpired(
        &self,
        key: &str,
        expires_ms: i64,
        now_ms: i64,
    ) -> Result<bool, SharedError> {
        crate::store::run_off_runtime(|| self.inner.consume_unexpired(key, expires_ms, now_ms))
            .map_err(|error| super::from_state_error(STORE, error))
    }
}

/// The system clock in epoch milliseconds: the store's own clock, never a host's injected one, so
/// a frozen replay clock cannot keep a spent value from expiring or an expired one alive.
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

tokio::task_local! {
    /// The shared store's failure in the call [`spend_failures`] wraps, if a spend failed.
    static SPEND_FAILURE: std::cell::RefCell<Option<SharedError>>;
}

/// The middleware just outside AFD's approval middleware (hosted modes): when a spend in the
/// shared store failed during the call, AFD refused the approval as if the value were spent; the
/// answer becomes the store's own, `WORKSPACE_SHARED_TIMEOUT` (retryable, `details.store`) for a
/// lock wait past `store.lock_timeout_ms`, `INTERNAL_ERROR` (retryable) otherwise, so a client
/// retries rather than asking for a new approval. Nothing ran either way.
pub(crate) fn spend_failures() -> afd::CommandMiddleware {
    std::sync::Arc::new(
        move |_name: String,
              _input: std::sync::Arc<serde_json::Value>,
              context: afd::CommandContext,
              next: afd::MiddlewareNext|
              -> afd::BoxFuture<'static, afd::CommandResult<serde_json::Value>> {
            Box::pin(
                SPEND_FAILURE.scope(std::cell::RefCell::new(None), async move {
                    let result = next(context).await;
                    let failed = SPEND_FAILURE.with(|cell| cell.borrow_mut().take());
                    match failed {
                        Some(SharedError::Timeout { store }) if !result.success => {
                            afd::failure(super::read_limit::shared_timeout(store))
                        }
                        Some(SharedError::Failed { .. }) if !result.success => {
                            afd::failure(super::read_limit::store_failed())
                        }
                        _ => result,
                    }
                }),
            )
        },
    )
}

/// AFD's [`ApprovalNonceStore`](afd::ApprovalNonceStore) over the shared store, so that an
/// approval nonce and relay evidence (`relay:<decisionId>`) are spent once across every process
/// behind one URL (section 10.2), under the key prefix `afd:`. A store failure spends nothing,
/// refuses the approval, and is reported by [`spend_failures`].
pub(crate) struct SharedApprovalNonces {
    store: std::sync::Arc<dyn NonceStore>,
}

impl SharedApprovalNonces {
    pub(crate) fn new(store: std::sync::Arc<dyn NonceStore>) -> Self {
        Self { store }
    }
}

#[async_trait::async_trait]
impl afd::ApprovalNonceStore for SharedApprovalNonces {
    async fn consume(&self, nonce: &str, expires_at: i64) -> bool {
        let store = std::sync::Arc::clone(&self.store);
        let key = format!("afd:{nonce}");
        let spent = crate::store::store_blocking(move || {
            store.consume_unexpired(&key, expires_at, now_ms())
        })
        .await;
        let failure = match spent {
            Ok(Ok(spent)) => return spent,
            Ok(Err(error)) => {
                match &error {
                    SharedError::Timeout { store } => {
                        tracing::warn!(target: "umbel::shared", store, "a shared store was held past store.lock_timeout_ms; the approval is refused");
                    }
                    SharedError::Failed { store, message } => {
                        tracing::error!(target: "umbel::shared", store, %message, "a shared store failed; the approval is refused");
                    }
                }
                error
            }
            Err(error) => {
                tracing::error!(target: "umbel::shared", %error, "spending an approval nonce did not finish; the approval is refused");
                SharedError::Failed {
                    store: STORE,
                    message: error.to_string(),
                }
            }
        };
        let _ = SPEND_FAILURE.try_with(|cell| *cell.borrow_mut() = Some(failure));
        false
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use rusqlite::Connection;
    use std::sync::{Arc, Barrier};
    use umbel_store::state::{MAX_KEEP_MS, MAX_KEY_BYTES};

    /// The most expired rows one write purges, as the embedded store does.
    const PURGE_BATCH: i64 = 64;

    fn store(dir: &Path) -> SqliteNonces {
        store_waiting(dir, 1_000)
    }

    fn store_waiting(dir: &Path, lock_timeout_ms: u64) -> SqliteNonces {
        SqliteNonces::new(&dir.join("shared").join("nonces.sqlite3"), lock_timeout_ms)
    }

    #[test]
    fn a_key_is_spent_once_and_stays_spent_until_its_row_expires() {
        let dir = tempfile::tempdir().unwrap();
        let nonces = store(dir.path());
        assert!(!dir.path().join("shared").exists(), "opened on first use");
        assert!(nonces.consume("a", 1_000, 0).unwrap());
        assert!(!nonces.consume("a", 1_000, 1).unwrap());
        // Past its expiry, the row is still there until a write purges it: still spent.
        assert!(!nonces.consume("a", 5_000, 2_000).unwrap());
        assert!(nonces.consume("relay:a", 1_000, 0).unwrap());
        // Empty and oversized keys are never spent.
        assert!(!nonces.consume("", 1_000, 0).unwrap());
        assert!(
            !nonces
                .consume(&"k".repeat(MAX_KEY_BYTES + 1), 1_000, 0)
                .unwrap()
        );
    }

    #[test]
    fn expiry_is_kept_between_the_spend_and_the_longest_keep() {
        let dir = tempfile::tempdir().unwrap();
        let nonces = store(dir.path());
        assert!(nonces.consume("past", -5, 100).unwrap());
        assert!(nonces.consume("far", i64::MAX, 100).unwrap());
        let connection =
            rusqlite::Connection::open(dir.path().join("shared").join("nonces.sqlite3")).unwrap();
        let expiry = |key: &str| -> i64 {
            connection
                .query_row(
                    "SELECT expires_ms FROM spent WHERE key = ?1",
                    rusqlite::params![key],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert_eq!(expiry("past"), 100);
        assert_eq!(expiry("far"), 100 + MAX_KEEP_MS);
    }

    #[test]
    fn concurrent_spends_across_handles_admit_exactly_one() {
        let dir = tempfile::tempdir().unwrap();
        // The handles contend to create the file and to spend, which passed 1 s on a loaded Windows
        // runner. This tests who wins, not how long a lock wait may be, so allow a long one (#5352).
        let handles: Vec<Arc<SqliteNonces>> = (0..4)
            .map(|_| Arc::new(store_waiting(dir.path(), 60_000)))
            .collect();
        let barrier = Arc::new(Barrier::new(16));
        let threads: Vec<_> = (0..16)
            .map(|n| {
                let nonces = Arc::clone(&handles[n % 4]);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    nonces.consume("contested", 60_000, 0).unwrap()
                })
            })
            .collect();
        let spent = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .filter(|spent| *spent)
            .count();
        assert_eq!(spent, 1);
    }

    #[test]
    fn writes_purge_expired_rows_and_the_file_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let nonces = store(dir.path());
        for n in 0..100 {
            nonces.consume(&format!("k{n}"), 10, 0).unwrap();
        }
        nonces.consume("late", 10_000, 1_000).unwrap();
        let rows: i64 =
            rusqlite::Connection::open(dir.path().join("shared").join("nonces.sqlite3"))
                .unwrap()
                .query_row("SELECT COUNT(*) FROM spent", [], |row| row.get(0))
                .unwrap();
        assert_eq!(rows, 101 - PURGE_BATCH);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let shared = dir.path().join("shared");
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&shared), 0o700);
            assert_eq!(mode(&shared.join("nonces.sqlite3")), 0o600);
        }
    }

    #[test]
    fn a_held_store_times_out_and_spends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("shared").join("nonces.sqlite3");
        let quick = SqliteNonces::new(&path, 50);
        assert!(quick.consume("warm", 1_000, 0).unwrap());
        let holder = Connection::open(&path).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert_eq!(
            quick.consume("a", 1_000, 0).unwrap_err(),
            SharedError::Timeout { store: "nonces" }
        );
        holder.execute_batch("ROLLBACK").unwrap();
        assert!(quick.consume("a", 1_000, 0).unwrap());
    }

    #[tokio::test]
    async fn the_approval_adapter_fails_closed() {
        struct Broken;
        impl NonceStore for Broken {
            fn consume(&self, _: &str, _: i64, _: i64) -> Result<bool, SharedError> {
                Err(SharedError::Failed {
                    store: STORE,
                    message: "broken".into(),
                })
            }
        }
        let adapter = SharedApprovalNonces::new(Arc::new(Broken));
        assert!(!afd::ApprovalNonceStore::consume(&adapter, "n", i64::MAX).await);
        let dir = tempfile::tempdir().unwrap();
        let adapter = SharedApprovalNonces::new(Arc::new(store(dir.path())));
        let expires = now_ms() + 60_000;
        assert!(afd::ApprovalNonceStore::consume(&adapter, "n", expires).await);
        assert!(!afd::ApprovalNonceStore::consume(&adapter, "n", expires).await);
    }
}

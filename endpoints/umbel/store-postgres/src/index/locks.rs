//! Locking primitives for [`super::PgDirectory`] (phase 6 specification, section 4.8; D139):
//! - `INDEX_WRITER_LOCK`: session-level PostgreSQL advisory lock (`AdvisoryNamespace::IndexWriter`)
//!   held on a dedicated non-pooled [`PgDedicatedConnection`] for the writer session's lifetime
//!   (reusing one standby dedicated connection across contention polls).
//! - `META_LOCK`: in-process `Send + Sync` lock (`Mutex<bool>` + `Condvar`) protecting local reload
//!   against commit while remote machines rely on 10-minute deferred deletion.

use std::collections::HashMap;
use std::io;
use std::sync::{Arc, Condvar, Mutex, PoisonError};

use tantivy::directory::DirectoryLock;
use tantivy::directory::error::LockError;
use umbel_store::StoreError;

use crate::connect::{PgDedicatedConnection, PgPool};
use crate::error::map_pg_error;
use crate::schema::SchemaName;
use crate::tx::{
    AdvisoryNamespace, TxAccess, advisory_lock_key, begin_read_tx, check_readable_head,
};

/// In-process `Send + Sync + 'static` lock suitable for tantivy's [`DirectoryLock`].
#[derive(Debug, Clone, Default)]
pub(crate) struct InProcessLock {
    inner: Arc<InProcessLockInner>,
}

#[derive(Debug, Default)]
struct InProcessLockInner {
    held: Mutex<bool>,
    wake: Condvar,
}

struct InProcessLockGuard {
    inner: Arc<InProcessLockInner>,
}

impl Drop for InProcessLockGuard {
    fn drop(&mut self) {
        {
            let mut held = self
                .inner
                .held
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            *held = false;
        }
        self.inner.wake.notify_one();
    }
}

impl InProcessLock {
    /// Acquire the lock (blocking if `is_blocking`, or returning [`LockError::LockBusy`]
    /// immediately if already held when `!is_blocking`).
    pub(crate) fn acquire(&self, is_blocking: bool) -> Result<DirectoryLock, LockError> {
        let mut held = self
            .inner
            .held
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        while *held {
            if !is_blocking {
                return Err(LockError::LockBusy);
            }
            held = self
                .inner
                .wake
                .wait(held)
                .unwrap_or_else(PoisonError::into_inner);
        }
        *held = true;
        drop(held);
        Ok(DirectoryLock::from(Box::new(InProcessLockGuard {
            inner: Arc::clone(&self.inner),
        })))
    }
}

/// Active writer-session state shared between [`super::PgDirectory`] and the held
/// [`PgWriterLockGuard`].
#[derive(Default)]
pub(crate) struct WriterState {
    /// Whether this `PgDirectory` currently holds `INDEX_WRITER_LOCK`.
    pub(crate) active: bool,
    /// Dedicated connection currently holding the session advisory lock.
    pub(crate) conn: Option<Arc<PgDedicatedConnection>>,
    /// Standby dedicated connection reused across 50 ms `try_acquire` polls during contention.
    pub(crate) standby_conn: Option<Arc<PgDedicatedConnection>>,
    /// Compare-and-set generation expected on the next `index_meta` commit.
    pub(crate) expected_generation: Option<i64>,
    /// Staged `.managed.json` bytes waiting to commit atomically with `meta.json` (or post-GC
    /// flush on lock drop when `committed == true`).
    pub(crate) pending_managed: Option<Vec<u8>>,
    /// Segment files uploaded to PostgreSQL during this uncommitted writer hold; cleared once
    /// `meta.json` commits, or soft-deleted on drop if the session aborts/fails.
    pub(crate) uploaded_in_session: Vec<String>,
    /// Set to `true` once `meta.json` has been committed during this lock hold; cleared on drop.
    /// Ensures `abort()` never flushes staged `.managed.json` bytes.
    pub(crate) committed: bool,
    /// Final committed generation recorded while still holding `INDEX_WRITER_LOCK` (including any
    /// post-commit `.managed.json` flush), before releasing the lock.
    pub(crate) last_committed_gen: Option<u64>,
    /// Last typed [`StoreError`] produced inside the active writer session (including background
    /// tantivy indexing threads) so `PgIndex` / `PgWriterSession` can unwrap it past tantivy's
    /// `io::Error`.
    pub(crate) last_error: Option<StoreError>,
}

impl std::fmt::Debug for WriterState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WriterState")
            .field("active", &self.active)
            .field("has_standby_conn", &self.standby_conn.is_some())
            .field("expected_generation", &self.expected_generation)
            .field("has_pending_managed", &self.pending_managed.is_some())
            .field("uploaded_in_session", &self.uploaded_in_session.len())
            .field("committed", &self.committed)
            .field("last_committed_gen", &self.last_committed_gen)
            .field("has_last_error", &self.last_error.is_some())
            .finish_non_exhaustive()
    }
}

/// Callback invoked right after acquiring `INDEX_WRITER_LOCK` (before exposing the lock to
/// tantivy) to reconcile any uncommitted orphan segments left by a crashed/aborted prior holder.
pub(crate) type OnAcquireFn =
    Box<dyn Fn(&Arc<PgDedicatedConnection>) -> Result<(), StoreError> + Send + Sync>;

/// Callback invoked on [`PgWriterLockGuard::drop`] while the session advisory lock is still held
/// so any post-commit `garbage_collect` `.managed.json` update is persisted before unlocking.
/// Returns the new generation when the flush succeeded.
pub(crate) type PostCommitFlushFn =
    Box<dyn Fn(&Arc<PgDedicatedConnection>, i64, &[u8]) -> Option<i64> + Send + Sync>;

/// Callback invoked on [`PgWriterLockGuard::drop`] when `!committed` while the session advisory
/// lock is still held, soft-deleting any segments uploaded during the aborted/failed session.
pub(crate) type AbortCleanupFn = Box<dyn Fn(&Arc<PgDedicatedConnection>, &[String]) + Send + Sync>;

/// Dedicated-connection PostgreSQL session advisory lock backing tantivy's `INDEX_WRITER_LOCK`.
pub(crate) struct PgWriterLockGuard {
    conn: Arc<PgDedicatedConnection>,
    key: (i32, i32),
    writer_state: Arc<Mutex<WriterState>>,
    flush_post_commit: PostCommitFlushFn,
    cleanup_aborted: AbortCleanupFn,
}

impl PgWriterLockGuard {
    /// Non-blocking acquisition of `INDEX_WRITER_LOCK` on a dedicated non-pooled connection.
    ///
    /// Reuses a single standby dedicated connection across contention polls so waiting up to
    /// `store.lock_timeout_ms` never performs repeated TLS/SCRAM handshakes.
    pub(crate) fn try_acquire(
        pool: &PgPool,
        schema: &SchemaName,
        writer_state: Arc<Mutex<WriterState>>,
        on_acquire: OnAcquireFn,
        flush_post_commit: PostCommitFlushFn,
        cleanup_aborted: AbortCleanupFn,
    ) -> Result<DirectoryLock, LockError> {
        let reused = {
            let mut st = writer_state.lock().unwrap_or_else(PoisonError::into_inner);
            st.standby_conn.take()
        };
        let conn = match reused {
            Some(c) => c,
            None => match pool.connect_dedicated() {
                Ok(c) => Arc::new(c),
                Err(err) => {
                    record_writer_error(&writer_state, err.clone());
                    return Err(store_err_to_lock_err(err));
                }
            },
        };
        let key = advisory_lock_key(AdvisoryNamespace::IndexWriter, schema.as_str());
        let (k1, k2) = key;
        let acquired = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let got: bool = client
                .query_one(
                    "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                    &[&k1, &k2],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            Ok(got)
        });
        let got = match acquired {
            Ok(v) => v,
            Err(err) => {
                // Drop broken connection instead of returning it to standby.
                record_writer_error(&writer_state, err.clone());
                return Err(store_err_to_lock_err(err));
            }
        };
        if !got {
            let mut st = writer_state.lock().unwrap_or_else(PoisonError::into_inner);
            if st.standby_conn.is_none() {
                st.standby_conn = Some(conn);
            }
            return Err(LockError::LockBusy);
        }

        // Read head + current generation under the newly acquired lock; refuse retired/frozen
        // spaces before exposing the lock to tantivy.
        let schema_c = schema.clone();
        let meta_read: Result<i64, StoreError> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = check_readable_head(&tx, &schema_c).await?;
            if head.frozen_move_id.is_some() {
                return Err(StoreError::Frozen);
            }
            let s = schema_c.as_str();
            let row = tx
                .query_opt(
                    &format!(
                        "SELECT generation FROM {s}.index_meta WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
            let gen_i64: i64 = row.get(0);
            if gen_i64 < 0 {
                return Err(StoreError::Corrupt(format!(
                    "negative index_meta.generation {gen_i64}"
                )));
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(gen_i64)
        });

        let generation = match meta_read {
            Ok(g) => g,
            Err(err) => {
                unlock_advisory(&conn, key);
                record_writer_error(&writer_state, err.clone());
                return Err(store_err_to_lock_err(err));
            }
        };

        // Reconcile any uncommitted segments orphaned by a previous crashed/aborted writer while
        // `INDEX_WRITER_LOCK` guarantees no other writer is active.
        if let Err(err) = on_acquire(&conn) {
            unlock_advisory(&conn, key);
            record_writer_error(&writer_state, err.clone());
            return Err(store_err_to_lock_err(err));
        }

        {
            let mut st = writer_state.lock().unwrap_or_else(PoisonError::into_inner);
            st.active = true;
            st.conn = Some(Arc::clone(&conn));
            st.expected_generation = Some(generation);
            st.pending_managed = None;
            st.uploaded_in_session.clear();
            st.committed = false;
            st.last_committed_gen = None;
            st.last_error = None;
        }

        Ok(DirectoryLock::from(Box::new(Self {
            conn,
            key,
            writer_state,
            flush_post_commit,
            cleanup_aborted,
        })))
    }
}

impl Drop for PgWriterLockGuard {
    fn drop(&mut self) {
        let (post_commit, aborted_uploads, base_committed_gen) = {
            let mut st = self
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            let aborted = std::mem::take(&mut st.uploaded_in_session);
            let (pending, committed_gen) = if st.committed {
                let exp = st.expected_generation;
                (st.pending_managed.take().zip(exp), exp)
            } else {
                st.pending_managed = None;
                (None, None)
            };
            st.active = false;
            st.conn = None;
            st.expected_generation = None;
            st.committed = false;
            (pending, aborted, committed_gen)
        };

        let mut final_gen = base_committed_gen;
        if let Some((managed_bytes, expected_gen)) = post_commit
            && let Some(new_gen) =
                (self.flush_post_commit)(&self.conn, expected_gen, &managed_bytes)
        {
            final_gen = Some(new_gen);
        }
        if let Some(g) = final_gen
            && let Ok(g_u64) = u64::try_from(g)
        {
            let mut st = self
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            st.last_committed_gen = Some(g_u64);
        }
        if !aborted_uploads.is_empty() {
            (self.cleanup_aborted)(&self.conn, &aborted_uploads);
        }
        unlock_advisory(&self.conn, self.key);
    }
}

fn unlock_advisory(conn: &PgDedicatedConnection, key: (i32, i32)) {
    let (k1, k2) = key;
    let _ = conn.with_client(move |client_mutex| async move {
        let client = client_mutex.lock().await;
        let _ = client
            .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
            .await;
        Ok(())
    });
}

fn record_writer_error(writer_state: &Arc<Mutex<WriterState>>, err: StoreError) {
    let mut st = writer_state.lock().unwrap_or_else(PoisonError::into_inner);
    if st.last_error.is_none() {
        st.last_error = Some(err);
    }
}

fn store_err_to_lock_err(err: StoreError) -> LockError {
    match err {
        StoreError::Busy => LockError::LockBusy,
        other => LockError::IoError(Arc::new(io::Error::other(other.to_string()))),
    }
}

/// Map of ad-hoc in-process locks keyed by filename for any non-standard lock path.
#[derive(Debug, Default)]
pub(crate) struct CustomLocks {
    locks: Mutex<HashMap<String, InProcessLock>>,
}

impl CustomLocks {
    pub(crate) fn acquire(
        &self,
        name: &str,
        is_blocking: bool,
    ) -> Result<DirectoryLock, LockError> {
        let lock = {
            let mut map = self.locks.lock().unwrap_or_else(PoisonError::into_inner);
            map.entry(name.to_owned()).or_default().clone()
        };
        lock.acquire(is_blocking)
    }
}

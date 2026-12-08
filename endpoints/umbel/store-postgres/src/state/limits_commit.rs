//! Rate-limit writes commit without waiting for their WAL flush (D244, amending section 5.3 of
//! the phase 6 specification), and the verified window caches never outlive the server start
//! they were filled under.
//!
//! `limit_hits` admissions and `limit_bytes` samples set `synchronous_commit = off` for their own
//! transaction only ([`crate::tx::begin_limit_write_tx`]), so pooled connections keep their
//! setting; the journal still enforces at least `local` (D242), and every other state write keeps
//! the server's setting. Other instances see the rows at `COMMIT` as before, and admission stays
//! atomic under the per-key advisory lock. A database crash can lose the counted calls not yet
//! flushed (up to about three times `wal_writer_delay`, 600 ms by default). These commits also
//! stop waiting for a synchronous standby, so a failover can lose the calls not yet replicated,
//! bounded by replication lag. Either way a caller can briefly exceed its limit.
//!
//! The crash also rolls back what the caches key on: PostgreSQL can hand a lost transaction's
//! `xid` to a new one, and a lost `limit_delete_gen` advance can later repeat a generation the
//! cache already holds. Trusting either could skip a new row or a tampering `UPDATE`. So every
//! rate-limit transaction reads the server start marker ([`crate::tx::SERVER_START_MARKER_SQL`])
//! in its setup query and takes its cache handles from [`MarkerCaches::for_marker`]: a new marker
//! replaces both caches with empty ones, and a full reconciliation then re-verifies every row.
//! Handles taken under an earlier marker keep pointing at the replaced caches, so work begun
//! before the restart (a window load, a post-commit fold) can never write into the new ones. A
//! marker already replaced gets detached empty caches and never becomes current again, so a
//! straggler from before the restart cannot make the caches flip back and forth.
//!
//! The marker's crash half relies on crash recovery resetting `pg_stat_archiver.stats_reset`
//! (it discards the cumulative statistics), which PostgreSQL does not document as a contract.
//! `store-postgres/tests/it/limits_async_commit.rs` asserts it on every supported major: 16, 18
//! and 19 on every pull request, 17 on the daily and manual runs. Re-check it when adding a major.

use std::sync::{Arc, Mutex, MutexGuard};

use super::limits_cache::VerifiedWindowCache;

#[derive(Default)]
struct MarkerState {
    marker: Option<String>,
    /// Markers that were current once and have been replaced.
    retired: Vec<String>,
    hits: VerifiedWindowCache<()>,
    bytes: VerifiedWindowCache<u64>,
}

/// The `limit_hits` and `limit_bytes` verified window caches of one
/// [`super::limits::PgLimitStore`], scoped to the server start marker they were filled under.
#[derive(Clone, Default)]
pub(super) struct MarkerCaches(Arc<Mutex<MarkerState>>);

impl MarkerCaches {
    fn lock(&self) -> MutexGuard<'_, MarkerState> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The cache handles for a transaction that read `observed`: the current caches when it is
    /// the recorded marker; detached empty caches when it is a marker already replaced; otherwise
    /// fresh empty caches, which become current.
    pub(super) fn for_marker(
        &self,
        observed: &str,
    ) -> (VerifiedWindowCache<()>, VerifiedWindowCache<u64>) {
        let mut state = self.lock();
        if state.marker.as_deref() == Some(observed) {
            return (state.hits.clone(), state.bytes.clone());
        }
        if state.retired.iter().any(|m| m == observed) {
            return Default::default();
        }
        if let Some(previous) = state.marker.replace(observed.to_owned()) {
            state.retired.push(previous);
        }
        state.hits = VerifiedWindowCache::default();
        state.bytes = VerifiedWindowCache::default();
        (state.hits.clone(), state.bytes.clone())
    }

    /// Clear the current `limit_hits` cache (after an import or a move replaces its rows).
    pub(super) fn clear_hits(&self) {
        self.lock().hits.clear();
    }

    /// Clear the current `limit_bytes` cache (after an import or a move replaces its rows).
    pub(super) fn clear_bytes(&self) {
        self.lock().bytes.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_marker_replaces_the_caches_and_earlier_handles_stay_apart() {
        let caches = MarkerCaches::default();
        let (h1, b1) = caches.for_marker("t1");
        let (h1_again, b1_again) = caches.for_marker("t1");
        assert!(h1.same_cache(&h1_again) && b1.same_cache(&b1_again));
        let (h2, b2) = caches.for_marker("t2");
        assert!(
            !h1.same_cache(&h2) && !b1.same_cache(&b2),
            "a new server start must replace both caches"
        );
        let (h2_again, _) = caches.for_marker("t2");
        assert!(h2.same_cache(&h2_again));
        let (h1_late, b1_late) = caches.for_marker("t1");
        assert!(
            !h1_late.same_cache(&h1) && !h1_late.same_cache(&h2) && !b1_late.same_cache(&b2),
            "a replaced marker must get detached caches"
        );
        let (h2_still, _) = caches.for_marker("t2");
        assert!(
            h2.same_cache(&h2_still),
            "a replaced marker must not become current again"
        );
    }
}

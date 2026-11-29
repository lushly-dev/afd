//! Shared sliding-window request and read-byte rate limits (phase 5 section 11; phase 6
//! section 3.1, 5.3).

use super::StateResult;

/// What a limit decided for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    /// Under the limit: the request was counted.
    Allowed,
    /// At the limit: nothing was counted. A request at `retry_after_ms` from now is the earliest
    /// that the window can admit.
    Refused {
        /// Milliseconds until the oldest counted request holding the key at its limit leaves the
        /// window; at least 1.
        retry_after_ms: i64,
    },
}

/// Shared rate-limit counter store.
pub trait LimitStore: Send + Sync {
    /// Count one request against `key` at `now_ms` when fewer than `limit` requests of `key` were
    /// counted in the `window_ms` before it, atomically across every process sharing the store.
    ///
    /// # Errors
    /// [`super::StateError::Timeout`], [`super::StateError::Unavailable`], or
    /// [`super::StateError::Failed`]; callers fail closed.
    fn hit(&self, key: &str, limit: u64, window_ms: i64, now_ms: i64) -> StateResult<Admission>;

    /// [`Self::hit`] for each `(key, now_ms)` pair in order, each seeing the ones before it.
    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<StateResult<Admission>> {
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
    ) -> StateResult<Admission>;

    /// Count `bytes` against `key` at `now_ms`, for `window_ms`.
    ///
    /// # Errors
    /// As [`Self::hit`].
    fn bytes_add(&self, key: &str, bytes: u64, window_ms: i64, now_ms: i64) -> StateResult<()>;
}

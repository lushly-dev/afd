//! Shared single-use nonce store (phase 5 section 10.2; phase 6 section 3.1, 5.3).

use super::StateResult;

/// The longest a spent key is kept: 31 days.
pub const MAX_KEEP_MS: i64 = 31 * 24 * 3_600_000;
/// The longest key: a nonce or an id, never content.
pub const MAX_KEY_BYTES: usize = 512;

/// Single-use nonce store for approval nonces, relay evidence, gateway `jti`s and spent person
/// decisions.
pub trait NonceStore: Send + Sync {
    /// Spend `key` at `now_ms`, keeping it until `expires_ms`.
    ///
    /// Returns `Ok(true)` for the one spend that recorded `key`, and `Ok(false)` when `key` was
    /// already spent (or is empty or longer than [`MAX_KEY_BYTES`]).
    ///
    /// # Errors
    /// [`super::StateError::Timeout`], [`super::StateError::Unavailable`], or
    /// [`super::StateError::Failed`]; callers fail closed.
    fn consume(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool>;

    /// Spend `key` only when `valid_until_ms` has not already passed on the store's authoritative
    /// clock (PostgreSQL `clock_timestamp()` in shared deployments, `now_ms` locally), while
    /// retaining the spent-nonce row until `keep_until_ms` (which may be longer than
    /// `valid_until_ms`, e.g. replay retention for gateway assertions and person decisions; Astra B4).
    ///
    /// # Errors
    /// Same as [`Self::consume`].
    fn consume_before(
        &self,
        key: &str,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    ) -> StateResult<bool> {
        if valid_until_ms <= now_ms {
            return Ok(false);
        }
        self.consume(key, keep_until_ms, now_ms)
    }

    /// Spend `key` only when `expires_ms` has not already passed on the store's authoritative
    /// clock (PostgreSQL `clock_timestamp()` in shared deployments, `now_ms` locally).
    ///
    /// # Errors
    /// Same as [`Self::consume`].
    fn consume_unexpired(&self, key: &str, expires_ms: i64, now_ms: i64) -> StateResult<bool> {
        self.consume_before(key, expires_ms, expires_ms, now_ms)
    }
}

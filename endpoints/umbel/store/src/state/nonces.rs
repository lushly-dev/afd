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
}

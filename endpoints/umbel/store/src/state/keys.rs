//! Host-key store trait (phase 6 specification, sections 3.1 and 5.5).
//!
//! Holds the host's symmetric keys (`approval`, `confirmation`, `limits`, `cursor`, `person`,
//! `relay`) and the loopback HTTP bearer token (`http.token`), created race-safely once so every
//! process or server instance sees the same bytes.

use super::StateResult;

/// Standard host key length in bytes (and minimum accepted length).
pub const KEY_BYTES: usize = 32;
/// Length of the loopback HTTP bearer token in lowercase hex characters.
pub const TOKEN_CHARS: usize = 64;

/// Host key store (local files in `state/keys/` on embedded; keyring entries under the root key
/// on PostgreSQL).
pub trait KeyStore: Send + Sync {
    /// Return the symmetric key named `name` (at least [`KEY_BYTES`] bytes), creating it once
    /// under a race when absent so concurrent callers always receive identical bytes.
    ///
    /// # Errors
    /// [`super::StateError::Invalid`] for an invalid name, [`super::StateError::Corrupt`] if an
    /// existing key is shorter than [`KEY_BYTES`], or [`super::StateError::Failed`] /
    /// [`super::StateError::Unavailable`].
    fn ensure_key(&self, name: &str) -> StateResult<Vec<u8>>;

    /// Read an existing key named `name` without creating it (`None` when absent).
    ///
    /// # Errors
    /// As [`Self::ensure_key`].
    fn read_key(&self, name: &str) -> StateResult<Option<Vec<u8>>>;

    /// Return the bearer token named `name` ([`TOKEN_CHARS`] lowercase hex chars), creating it
    /// once under a race when absent.
    ///
    /// # Errors
    /// As [`Self::ensure_key`].
    fn ensure_token(&self, name: &str) -> StateResult<String>;
}

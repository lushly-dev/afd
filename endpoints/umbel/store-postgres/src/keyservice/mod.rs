//! External key service abstraction (`KeyService`, phase 6 specification section 4.7; D149).
//!
//! `shared` deployments and any `postgres` keyring wrap all epoch keys under per-period keys and
//! all long-lived entries under a root key held inside a key service that never exports key
//! material and can truly destroy period keys.

pub mod pkcs11;
#[cfg(feature = "testkit")]
pub mod test_service;

use std::fmt;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;
use zeroize::Zeroizing;

pub use pkcs11::{Pkcs11Config, Pkcs11KeyService, finalize_pkcs11_modules};
#[cfg(feature = "testkit")]
pub use test_service::TestKeyService;

/// Wire version byte for wrapped key-service ciphertexts.
pub(crate) const WRAP_VERSION: u8 = 0x01;
/// Maximum validated length of a [`KeyHandle`] label.
const MAX_KEY_HANDLE_LEN: usize = 128;

/// Kind of key service configured in `[keyring.key_service]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyServiceKind {
    /// PKCS#11 library (`cryptoki`).
    Pkcs11,
    /// In-process test service (`testkit` feature only).
    Test,
}

/// Descriptive metadata reported by [`KeyService::descriptor`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyServiceDescriptor {
    /// Implementation kind (`pkcs11` or `test`).
    pub kind: KeyServiceKind,
    /// Product/model reported by the token or provider (e.g. `"SoftHSM v2"`).
    pub product: String,
    /// Manufacturer reported by the token or provider.
    pub manufacturer: String,
    /// Configured deletion delay in days (`keyring.key_service.deletion_delay_days`, 0..=365).
    pub deletion_delay_days: u64,
    /// Whether this token is a file-backed software token (such as SoftHSM), which the doctor's
    /// `keyring.key_service` refuses outside `testkit` builds (section 4.7).
    pub is_software_token: bool,
}

/// Opaque, validated handle referencing a key inside a [`KeyService`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct KeyHandle(String);

impl KeyHandle {
    /// Validate and construct a [`KeyHandle`] (1 to 128 visible ASCII characters).
    ///
    /// # Errors
    /// [`KeyServiceError::Invalid`] if `label` is empty, longer than 128 bytes, or contains
    /// whitespace or non-graphic ASCII characters.
    pub fn parse(label: impl Into<String>) -> Result<Self, KeyServiceError> {
        let label = label.into();
        if label.is_empty()
            || label.len() > MAX_KEY_HANDLE_LEN
            || !label.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err(KeyServiceError::Invalid(format!(
                "key handle `{label}` must be 1 to {MAX_KEY_HANDLE_LEN} visible ASCII characters"
            )));
        }
        Ok(Self(label))
    }

    /// Handle label string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for KeyHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Lifecycle state of a key managed by a [`KeyService`] (section 4.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyState {
    /// Key is live and may wrap and unwrap.
    Active,
    /// Key has been scheduled for destruction (cannot wrap/unwrap, waiting out provider delay).
    Destroying,
    /// Key material has been destroyed by the key service.
    Destroyed,
}

/// Confirmation returned by [`KeyService::destroy`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Destroyed {
    /// Resulting state (`Destroying` for delayed providers, `Destroyed` for immediate deletion).
    pub state: KeyState,
    /// Timestamp in Unix epoch milliseconds when destruction was recorded.
    pub destroyed_at_ms: i64,
}

/// Errors produced by a [`KeyService`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyServiceError {
    /// The key service or token cannot be reached (`KEYRING_UNAVAILABLE`).
    Unavailable(String),
    /// The referenced key does not exist or has already been destroyed.
    KeyDestroyed(String),
    /// A key's attributes show it is or was ever extractable (`CKA_NEVER_EXTRACTABLE` false).
    ExtractableKey(String),
    /// Cryptographic authentication or wrapping failed (tampered ciphertext or wrong AAD).
    CryptoFailed(String),
    /// Invalid handle, label, configuration or duplicate key.
    Invalid(String),
}

impl KeyServiceError {
    /// Map this key-service error onto [`StoreError`].
    #[must_use]
    pub fn to_store_error(&self) -> StoreError {
        match self {
            Self::Unavailable(_) => StoreError::Unavailable { retryable: true },
            Self::KeyDestroyed(msg) | Self::CryptoFailed(msg) => {
                StoreError::Corrupt(format!("key service: {msg}"))
            }
            Self::ExtractableKey(msg) | Self::Invalid(msg) => {
                StoreError::Invalid(format!("key service: {msg}"))
            }
        }
    }
}

impl fmt::Display for KeyServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(m) => write!(f, "key service unavailable: {m}"),
            Self::KeyDestroyed(m) => write!(f, "key destroyed or absent: {m}"),
            Self::ExtractableKey(m) => write!(f, "key was extractable and is refused: {m}"),
            Self::CryptoFailed(m) => write!(f, "key service crypto failed: {m}"),
            Self::Invalid(m) => write!(f, "key service invalid: {m}"),
        }
    }
}

impl std::error::Error for KeyServiceError {}

/// Key-management boundary holding non-extractable period and root keys (section 4.7, D149).
pub trait KeyService: Send + Sync {
    /// Describe this key service instance (kind, product, configured `deletion_delay_days`).
    fn descriptor(&self) -> KeyServiceDescriptor;

    /// Create a new non-extractable AES-256 key under `label`.
    ///
    /// # Errors
    /// [`KeyServiceError`] if `label` is invalid/duplicate, the key service is unavailable, or
    /// the created key fails the non-extractable attribute check.
    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError>;

    /// Wrap a 32-byte secret under `key` with authenticated associated data `aad`.
    ///
    /// # Errors
    /// [`KeyServiceError`] if `key` is destroyed, extractable, or wrapping fails.
    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, KeyServiceError>;

    /// Unwrap a 32-byte secret wrapped by [`Self::wrap`], verifying `aad`.
    ///
    /// # Errors
    /// [`KeyServiceError`] if `key` is destroyed, extractable, or authentication fails.
    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<Zeroizing<[u8; 32]>, KeyServiceError>;

    /// Permanently destroy (or schedule destruction of) `key` in the key service.
    ///
    /// Idempotent when `key` is already destroyed so interrupted destructions can resume cleanly.
    ///
    /// # Errors
    /// [`KeyServiceError::Unavailable`] / [`KeyServiceError::Invalid`].
    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError>;

    /// Query the current lifecycle state of `key`.
    ///
    /// # Errors
    /// [`KeyServiceError::ExtractableKey`] if the key exists but fails the non-extractable check;
    /// [`KeyServiceError::Unavailable`] / [`KeyServiceError::Invalid`].
    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError>;
}

pub(crate) fn now_ms() -> i64 {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    i64::try_from(millis).unwrap_or(i64::MAX)
}

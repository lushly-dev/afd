//! Shared event-cursor store trait (phase 6 specification, sections 3.1 and 5.3).

use serde::{Deserialize, Serialize};

use super::{StateError, StateResult};

/// The characters of a cursor key: a lowercase hex SHA-256.
pub const CURSOR_KEY_CHARS: usize = 64;

/// Check that `key` is a cursor key, 64 lowercase hex characters (D245: one rule both backends
/// call).
///
/// # Errors
/// [`StateError::Invalid`] when it is not one.
pub fn check_cursor_key(key: &str) -> StateResult<()> {
    if key.len() == CURSOR_KEY_CHARS && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(())
    } else {
        Err(StateError::invalid(
            "a cursor key is 64 lowercase hex characters",
        ))
    }
}

/// Check `key` and every one of `legacy_keys` before any is read, so a read with a key that is
/// not one is refused whichever key holds the record (#4539 row 12).
///
/// # Errors
/// [`StateError::Invalid`] for the first key that is not one.
pub fn check_cursor_keys(key: &str, legacy_keys: &[String]) -> StateResult<()> {
    check_cursor_key(key)?;
    legacy_keys.iter().try_for_each(|k| check_cursor_key(k))
}

/// Actor metadata stored inside a cursor record (`schemas/cursor-file.v1.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorActor {
    /// Wire actor kind (`human`, `agent`, `service`, `script`).
    pub kind: String,
    /// Actor id.
    pub id: String,
}

/// One stored cursor value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorRecord {
    /// Cursor file schema version (`1`; `0` before the collapse, D234/D259).
    pub version: u32,
    /// Writing actor.
    pub actor: CursorActor,
    /// Consumer name (`^[a-z0-9][a-z0-9._-]{0,63}$`).
    pub consumer: String,
    /// Opaque cursor string: the host writes cursor version 2's plain form, `v2:<space>:<seq>`
    /// (version 0's `v0:<space>:<seq>` before the collapse, D259).
    pub cursor: String,
    /// UTC timestamp when acknowledged.
    pub updated_at: String,
}

/// A cursor [`CursorStore::read`] found, with the key it was stored under: the caller's own, or
/// the legacy one it fell back to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredCursor {
    /// The key the record was stored under.
    pub key: String,
    /// The record.
    pub record: CursorRecord,
}

/// Per-space, per-principal, per-consumer event cursor store (section 3.1).
///
/// A key is the lowercase hex SHA-256 the host derives from the principal and the consumer
/// (`schemas/cursor-file.v1.json`), so no caller-chosen string reaches the store. Last writer
/// wins; there is no lock.
pub trait CursorStore: Send + Sync {
    /// Read the cursor stored under `(space, key)`, falling back in order to `legacy_keys` when
    /// absent (phase 5 section 4.6, `[principal.equivalents]`). A record found under one key is
    /// returned without reading the next, and one that cannot be read is an error, never a
    /// fallback. Every key is checked ([`check_cursor_keys`]) before any is read.
    ///
    /// # Errors
    /// [`super::StateError::Invalid`] for a space or key that is not one,
    /// [`super::StateError::Corrupt`] on a malformed cursor, [`super::StateError::Failed`] /
    /// [`super::StateError::Unavailable`] on I/O failure.
    fn read(
        &self,
        space: &str,
        key: &str,
        legacy_keys: &[String],
    ) -> StateResult<Option<StoredCursor>>;

    /// Atomically store `record` under `(space, key)` (last writer wins; readers see either the
    /// old record or the new one, never a partial write).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn write(&self, space: &str, key: &str, record: &CursorRecord) -> StateResult<()>;
}

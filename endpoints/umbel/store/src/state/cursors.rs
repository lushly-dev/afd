//! Shared event-cursor store trait (phase 6 specification, sections 3.1 and 5.3).

use serde::{Deserialize, Serialize};

use super::StateResult;

/// Actor metadata stored inside a cursor record (`schemas/cursor-file.v0.json`).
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
    /// Cursor file schema version (`0`).
    pub version: u32,
    /// Writing actor.
    pub actor: CursorActor,
    /// Consumer name (`^[a-z0-9][a-z0-9._-]{0,63}$`).
    pub consumer: String,
    /// Opaque cursor string (`v0:<space>:<seq>` or `v1:<sealed>`).
    pub cursor: String,
    /// UTC timestamp when acknowledged.
    pub updated_at: String,
}

/// Per-space, per-principal, per-consumer event cursor store (section 3.1).
pub trait CursorStore: Send + Sync {
    /// Read the cursor stored under `(space, key)`, falling back in order to `legacy_keys` when
    /// absent (phase 5 section 4.6, `[principal.equivalents]`).
    ///
    /// # Errors
    /// [`super::StateError::Corrupt`] on a malformed cursor, [`super::StateError::Failed`] /
    /// [`super::StateError::Unavailable`] on I/O failure.
    fn read(
        &self,
        space: &str,
        key: &str,
        legacy_keys: &[String],
    ) -> StateResult<Option<CursorRecord>>;

    /// Atomically store `record` under `(space, key)` (last writer wins; readers see either the
    /// old record or the new one, never a partial write).
    ///
    /// # Errors
    /// [`super::StateError`].
    fn write(&self, space: &str, key: &str, record: &CursorRecord) -> StateResult<()>;
}

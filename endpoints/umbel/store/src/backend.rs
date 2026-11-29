//! Top-level `Backend` trait and descriptors (phase 6 specification, sections 2.4 and 3.1; D133).

use std::fmt;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::admin::StoreAdmin;
use crate::error::Result;
use crate::memory::MemoryStore;
use crate::traits::{DocumentStore, GraphStore, SearchIndex};

/// The kind of storage backend behind the store traits (D132).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendKind {
    /// Local SQLite + tantivy embedded reference backend.
    Embedded,
    /// Shared PostgreSQL backend.
    Postgres,
}

impl BackendKind {
    /// Wire spelling (`"embedded"` or `"postgres"`).
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Embedded => "embedded",
            Self::Postgres => "postgres",
        }
    }

    /// Parse from wire spelling.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "embedded" => Some(Self::Embedded),
            "postgres" => Some(Self::Postgres),
            _ => None,
        }
    }
}

impl fmt::Display for BackendKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Database server identity recorded in certification reports (`schemas/certification.v1.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerInfo {
    /// Product name (e.g. `"PostgreSQL"`).
    pub product: String,
    /// Major version number (e.g. `18`).
    pub major: u32,
    /// Full version string (e.g. `"18.6"`).
    pub version: String,
    /// Server cluster identifier (`pg_control_system().system_identifier`).
    pub system_identifier: String,
}

/// Self-description of one backend instance (section 3.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendDescriptor {
    /// Backend kind.
    pub kind: BackendKind,
    /// Implementing crate name (e.g. `"umbel-store-embedded"`).
    pub crate_name: String,
    /// Implementing crate version (e.g. `"0.1.0"`).
    pub crate_version: String,
    /// Backend's own schema version.
    pub schema_version: u32,
    /// Remote database server information; `None` for embedded.
    pub server: Option<ServerInfo>,
    /// Whether this backend seals data under rotating epochs.
    pub has_epochs: bool,
}

/// All traits for one opened space returned by [`Backend::open_space`] or
/// [`Backend::provision_space`].
#[derive(Clone)]
pub struct SpaceHandle {
    /// Documents, plugin records, record lanes and the change log.
    pub documents: Arc<dyn DocumentStore>,
    /// Structural graph.
    pub graph: Arc<dyn GraphStore>,
    /// Lexical search index.
    pub index: Arc<dyn SearchIndex>,
    /// Memory store (including erase methods and erasure outbox).
    pub memory: Arc<dyn MemoryStore>,
    /// Backend-neutral space administration.
    pub admin: Arc<dyn StoreAdmin>,
}

/// One backend instance held by the host (section 3.1): opens and provisions spaces, describes
/// itself and lists the spaces it holds.
pub trait Backend: Send + Sync {
    /// Describe this backend instance (kind, crate version, schema version, server, epochs).
    ///
    /// # Errors
    /// `Unavailable`, `Io`.
    fn descriptor(&self) -> Result<BackendDescriptor>;

    /// Open an existing space (or on embedded, open its directory, creating files on demand).
    ///
    /// If an unfinished retire mark is present, rolls retirement forward before returning
    /// [`crate::StoreError::Retired`].
    ///
    /// # Errors
    /// `Invalid`, `NotFound`, `Retired`, `SchemaMismatch`, `VersionUnsupported`, `Unavailable`,
    /// `Busy`, `Corrupt`, `Io`.
    fn open_space(&self, space: &str) -> Result<SpaceHandle>;

    /// Provision a new, empty space; refuses a space that already holds data.
    ///
    /// # Errors
    /// `Conflict` if the space already exists with data, `Invalid`, `Unavailable`, `Busy`, `Io`.
    fn provision_space(&self, space: &str) -> Result<SpaceHandle>;

    /// List the space ids held by this backend instance, sorted in UTF-8 byte order.
    ///
    /// # Errors
    /// `Unavailable`, `Io`.
    fn list_spaces(&self) -> Result<Vec<String>>;
}

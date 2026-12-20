//! Backend-neutral space administration (`StoreAdmin`, `KeyAdmin`, phase 6 specification section
//! 3.1; D133).
//!
//! Replaces the host's direct reach into concrete embedded store types for `store-show`,
//! `store-check`, snapshots, archives, moves and epoch rotation.

use serde::{Deserialize, Serialize};

use crate::access::ReaderFilter;
use crate::archive::{ArchiveHeads, ArchiveItem, SpaceDigests};
use crate::backend::BackendKind;
use crate::canonical::ContentHash;
use crate::document::Rev;
use crate::error::Result;
use crate::memory::KeyStatus;

/// Row counts in one reader's view, or totals under a derivation read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceCounts {
    /// Stored documents.
    pub documents: u64,
    /// Plugin records.
    pub records: u64,
    /// Changes in the log.
    pub changes: u64,
    /// Indexed chunks.
    pub chunks: u64,
    /// Graph nodes (distinct node ids).
    pub nodes: u64,
    /// Graph edge rows.
    pub edges: u64,
}

/// Index status returned by [`StoreAdmin::show`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexShow {
    /// Store revision the index reflects.
    pub applied: Rev,
    /// Index schema version.
    pub schema: u32,
    /// Live segment count.
    pub segments: usize,
    /// Live (undeleted) search chunks in the index.
    pub chunks: u64,
    /// On-disk or stored byte size.
    pub bytes: u64,
}

/// Memory store status returned by [`StoreAdmin::show`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryShow {
    /// Whether the memory store has been provisioned.
    pub provisioned: bool,
    /// Memory head revision (0 when unprovisioned).
    pub head: Rev,
    /// Memory schema version, when provisioned.
    pub schema_version: Option<u32>,
    /// Memory database bytes (0 when unprovisioned or not applicable).
    pub database_bytes: u64,
    /// Memory WAL bytes (0 when unprovisioned or not applicable).
    pub wal_bytes: u64,
    /// Memory key file bytes (0 for keyring-backed stores or unprovisioned).
    pub keys_bytes: u64,
    /// Key status, when provisioned.
    pub key_status: Option<KeyStatus>,
}

/// Durable freeze mark placed on a space during a move (section 6.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeMark {
    /// The move id (`mv-...`).
    pub move_id: String,
    /// Target backend instance id.
    pub target_backend: String,
    /// UTC timestamp to the millisecond when the space was frozen.
    pub frozen_at: String,
}

/// Durable retired mark placed on a moved source space (section 6.3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetiredMark {
    /// The move id (`mv-...`).
    pub move_id: String,
    /// Target backend instance id.
    pub target_backend: String,
    /// UTC timestamp to the millisecond when retirement began.
    pub retired_at: String,
    /// Whether key destruction and data deletion finished.
    pub completed: bool,
}

/// Check a move mark's fields and parse its time: a mark needs a move id, a target backend and a
/// UTC time to the millisecond (D245: one check both backends make, #4539 row 23).
fn check_move_mark(
    kind: &str,
    move_id: &str,
    target_backend: &str,
    at: &str,
    at_field: &str,
) -> Result<crate::memory::Millis> {
    if move_id.is_empty() || target_backend.is_empty() || at.is_empty() {
        return Err(crate::StoreError::invalid(format!(
            "{kind} mark requires non-empty moveId, targetBackend and {at_field}"
        )));
    }
    crate::memory::parse_instant(at)
        .map_err(|_| crate::StoreError::invalid(format!("invalid {kind} timestamp `{at}`")))
}

impl FreezeMark {
    /// Check the mark and return `frozen_at` in milliseconds.
    ///
    /// # Errors
    /// [`crate::StoreError::Invalid`] for an empty field or a time that is not an instant.
    pub fn check(&self) -> Result<crate::memory::Millis> {
        check_move_mark(
            "freeze",
            &self.move_id,
            &self.target_backend,
            &self.frozen_at,
            "frozenAt",
        )
    }
}

impl RetiredMark {
    /// Check the mark and return `retired_at` in milliseconds.
    ///
    /// # Errors
    /// [`crate::StoreError::Invalid`] for an empty field or a time that is not an instant.
    pub fn check(&self) -> Result<crate::memory::Millis> {
        check_move_mark(
            "retired",
            &self.move_id,
            &self.target_backend,
            &self.retired_at,
            "retiredAt",
        )
    }
}

/// Epoch key state for backends that encrypt under rotating epochs (section 3.1, 4.7).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEpochStatus {
    /// The active epoch new writes seal under.
    pub current: u64,
    /// Every epoch that still has live rows referencing it.
    pub live: Vec<u64>,
    /// Oldest epoch key still kept in the keyring.
    pub oldest_kept: u64,
    /// Whether the active epoch is past its rotation interval.
    pub rotation_overdue: bool,
    /// Whether a rotation from an older epoch is currently in progress.
    pub rotation_in_progress: bool,
}

/// Outcome of one incremental [`KeyAdmin::rotate_step`] batch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateStepResult {
    /// Rows re-encrypted into the current epoch in this step.
    pub rotated_rows: u64,
    /// Estimated rows still referencing older epochs after this step.
    pub remaining_rows: u64,
    /// Whether no rows remain in older epochs.
    pub completed: bool,
}

/// Operator statistics returned by [`StoreAdmin::show`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceShow {
    /// The space id.
    pub space: String,
    /// The backend kind.
    pub backend: BackendKind,
    /// The store's unique id (`store_id`).
    pub store_id: String,
    /// Store traits version.
    pub store_version: u32,
    /// Backend schema version.
    pub schema_version: u32,
    /// Document/record/change head revision.
    pub head: Rev,
    /// Graph applied revision.
    pub graph_applied: Rev,
    /// Lexical index details.
    pub index: IndexShow,
    /// Document store database bytes (0 if not applicable).
    pub database_bytes: u64,
    /// Document store WAL bytes (0 if not applicable).
    pub wal_bytes: u64,
    /// Counts readable by the caller.
    pub counts: SpaceCounts,
    /// Unfiltered totals, included only when requested for an operator.
    pub totals: Option<SpaceCounts>,
    /// Memory store details.
    pub memory: MemoryShow,
    /// Epoch state, when the backend uses epochs.
    pub epochs: Option<KeyEpochStatus>,
    /// Active freeze mark, if frozen for a move.
    pub frozen: Option<FreezeMark>,
    /// Active retired mark, if retired after a move.
    pub retired: Option<RetiredMark>,
    /// Number of non-expired entries in the host-side sorted-id cache (PostgreSQL only; section
    /// 4.6).
    pub id_cache_size: Option<usize>,
}

/// Severity of a [`CheckFinding`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckSeverity {
    /// Check passed.
    Pass,
    /// Non-fatal condition an operator should inspect.
    Warn,
    /// Integrity failure.
    Fail,
}

/// One finding produced by [`StoreAdmin::check`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckFinding {
    /// Stable check id (e.g. `"store.sqlite"`, `"store.index"`, `"store.access"`,
    /// `"store.revisions"`).
    pub id: String,
    /// Pass, warn or fail.
    pub severity: CheckSeverity,
    /// Human-readable description.
    pub message: String,
    /// Actionable recovery suggestion, when applicable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

/// Integrity report returned by [`StoreAdmin::check`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckReport {
    /// Findings in check order.
    pub findings: Vec<CheckFinding>,
}

impl CheckReport {
    /// Whether no finding has [`CheckSeverity::Fail`].
    #[must_use]
    pub fn healthy(&self) -> bool {
        self.findings
            .iter()
            .all(|finding| finding.severity != CheckSeverity::Fail)
    }
}

/// Epoch key administration for backends that seal data under rotating epochs (section 3.1, 4.7).
///
/// Backends without epochs (embedded) return [`crate::StoreError::Unsupported`] from
/// [`StoreAdmin::keys`].
pub trait KeyAdmin: Send + Sync {
    /// Current epoch state.
    ///
    /// # Errors
    /// `Unsupported`, `Unavailable`, `Io`, `Corrupt`.
    fn status(&self) -> Result<KeyEpochStatus>;

    /// Re-encrypt up to `batch_limit` rows from older epochs into the current epoch.
    ///
    /// # Errors
    /// `Unsupported`, `Invalid`, `Busy`, `Unavailable`, `Io`, `Corrupt`.
    fn rotate_step(&self, batch_limit: u32) -> Result<RotateStepResult>;

    /// Destroy `epoch`'s key after verifying that no row still references it.
    ///
    /// # Errors
    /// `EpochInUse` if any row still references `epoch`, `EpochMissing` if absent,
    /// `Unsupported`, `Unavailable`, `Io`.
    fn destroy_epoch(&self, epoch: u64) -> Result<()>;
}

/// One consistent read-only snapshot of a space's stores (documents/records/graph and memory),
/// held for `export` and `digest` without freezing writes (section 3.1, 6.2).
pub trait SpaceSnapshot: Send {
    /// Head revisions captured by this snapshot.
    fn heads(&self) -> ArchiveHeads;

    /// The source store's `store_id`.
    fn store_id(&self) -> &str;

    /// The source memory database's `store_id` when distinct from [`Self::store_id`] (e.g.
    /// embedded `memory.sqlite3`'s `meta.store_id`, needed for history-only memory archives).
    fn memory_store_id(&self) -> Option<&str> {
        None
    }

    /// Stream every archive item in this snapshot to `sink` in canonical order.
    ///
    /// # Errors
    /// `Corrupt`, `Io`, `Unavailable`, or any error returned by `sink`.
    fn export(&self, sink: &mut dyn FnMut(ArchiveItem) -> Result<()>) -> Result<()>;

    /// Compute section 6.1's keyless archive digest over this snapshot (never requires memory
    /// keys).
    ///
    /// # Errors
    /// `Corrupt`, `Io`, `Unavailable`.
    fn archive_digest(&self) -> Result<ContentHash>;

    /// Compute section 6.1's content digest over this snapshot (requires memory keys for live
    /// memory records).
    ///
    /// # Errors
    /// `Corrupt`, `Io`, `Unavailable`, `KeysMissing`, `KeysMismatch`, `KeyAbsent`, `SealInvalid`.
    fn content_digest(&self) -> Result<ContentHash>;

    /// Compute both section 6.1 digests (archive and content) over this snapshot.
    ///
    /// # Errors
    /// `Corrupt`, `Io`, `Unavailable`, `KeysMissing`, `KeysMismatch`, `KeyAbsent`, `SealInvalid`.
    fn digests(&self) -> Result<SpaceDigests> {
        Ok(SpaceDigests {
            archive: self.archive_digest()?,
            content: self.content_digest()?,
        })
    }
}

/// Minimal memory change trace projection for operator journal cross-checks (`store-check`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryChangeTrace {
    /// Memory change revision.
    pub rev: Rev,
    /// Writing call trace id, if any.
    pub trace_id: Option<String>,
    /// Epoch milliseconds when the change was recorded.
    pub at: i64,
}

/// Per-space backend-neutral administration (phase 6 specification, section 3.1).
pub trait StoreAdmin: Send + Sync {
    /// Operator statistics for `store-show`.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Unavailable`, `Corrupt`, `Io`.
    fn show(&self, reader: &ReaderFilter, include_totals: bool) -> Result<SpaceShow>;

    /// Integrity check for `store-check`: every seal opens, every mirror matches, revisions are
    /// dense and ordered, change logs match documents, and applied revisions are not past head.
    ///
    /// # Errors
    /// `Busy`, `Unavailable`, `Io`.
    fn check(&self) -> Result<CheckReport>;

    /// Section 6.1's archive and content digests from a consistent snapshot.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Unavailable`, `Corrupt`, `Io`.
    fn digest(&self) -> Result<SpaceDigests>;

    /// Take one consistent read-only snapshot without blocking concurrent writers.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Unavailable`, `Corrupt`, `Io`.
    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>>;

    /// Write a durable freeze mark: from commit, every write (including forget and erase) fails
    /// with [`crate::StoreError::Frozen`] while reads continue.
    ///
    /// # Errors
    /// `Frozen`, `Retired`, `Invalid`, `Busy`, `Unavailable`, `Io`.
    fn freeze(&self, mark: FreezeMark) -> Result<()>;

    /// Remove an active freeze mark, resuming writes. Idempotent when not frozen.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Unavailable`, `Io`.
    fn thaw(&self) -> Result<()>;

    /// Stream every archive item from a fresh consistent snapshot to `sink`.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Unavailable`, `Corrupt`, `Io`.
    fn export(&self, sink: &mut dyn FnMut(ArchiveItem) -> Result<()>) -> Result<()>;

    /// Import archive items into an **empty** space, refusing a non-empty space or damaged stream
    /// without leaving partial writes.
    ///
    /// Items must arrive in strictly ascending [`ArchiveItem::sort_key`] order, as [`Self::export`]
    /// gives them: a repeat or a step back is refused as `Invalid` (D253, checked by
    /// [`crate::archive::ArchiveOrder`]).
    /// # Errors
    /// `Conflict` when the target space is not empty, `Invalid`, `SealInvalid` when a live memory
    /// record's sealed parts, or a later version's copy of them, do not open under its key (#4735,
    /// #5424), `Corrupt`, `Frozen`, `Retired`,
    /// `Busy`, `Unavailable`, `Io`.
    fn import(&self, items: &mut dyn Iterator<Item = Result<ArchiveItem>>) -> Result<()>;

    /// Retire this space in section 6.3's durable order: (1) write durable retired mark so every
    /// handle answers `Retired` to reads and writes; (2) destroy memory/epoch keys; (3) delete
    /// data leaving only the mark; (4) mark completion.
    ///
    /// # Errors
    /// `Invalid`, `Busy`, `Unavailable`, `Io`.
    fn retire(&self, mark: RetiredMark) -> Result<()>;

    /// Roll an unfinished retire forward (steps 2–4). Answers `true` when an unfinished retire
    /// existed and was completed, `false` when none was pending.
    ///
    /// # Errors
    /// `Busy`, `Unavailable`, `Io`.
    fn retire_resume(&self) -> Result<bool>;

    /// Epoch key administration; backends without epochs answer [`crate::StoreError::Unsupported`].
    ///
    /// # Errors
    /// `Unsupported` on backends without epochs, `Unavailable`, `Io`.
    fn keys(&self) -> Result<Box<dyn KeyAdmin>>;

    /// Page memory change trace ids after `after` for operator journal cross-checks without
    /// reading document payloads or decrypting memory content. Backends that do not expose
    /// memory change traces answer [`crate::StoreError::Unsupported`].
    ///
    /// # Errors
    /// `NotProvisioned`, `Retired`, `Unsupported`, `Busy`, `Unavailable`, `Io`.
    fn memory_change_traces(&self, after: Rev, limit: u32) -> Result<Vec<MemoryChangeTrace>>;
}

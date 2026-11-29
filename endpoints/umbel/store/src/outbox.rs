//! The erasure log's store side, beside the memory store (phase 5 specification, section 8.5;
//! D120): every forget or erase appends the ids it removed to a per-space log, written in the
//! memory transaction that removes the erased rows, so a crash can never lose an entry; each
//! plugin instance that sweeps keeps how far through the log it has swept, so an instance that was
//! disabled, is new, or was restored from a copy sweeps what it has not yet seen.
//!
//! An entry holds memory record ids and a time, never a record's text.

use crate::error::Result;
use crate::memory::Millis;

/// The most ids one entry holds: an erasure of more records appends several entries.
pub const MAX_NOTICE_IDS: usize = 1_000;

/// One entry of a space's erasure log: the memory records one erasure took away.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErasureNotice {
    /// The entry's position in the log, which only grows; [`ErasureOutbox::erasure_swept`]
    /// records an instance's progress by it.
    pub seq: i64,
    /// The erased memory record ids, sorted, at most [`MAX_NOTICE_IDS`].
    pub ids: Vec<String>,
    /// When the erasure removed the rows.
    pub at: Millis,
}

/// The erasure log of a memory store (section 8.5), beside [`crate::MemoryStore`]: a backend
/// that erases keeps one. Store traits version 3 (phase 6) folds it into the memory store.
pub trait ErasureOutbox: Send + Sync {
    /// Up to `limit` entries `instance` has not swept, oldest first. First finishes any erasure a
    /// crash left between its key file's commit and the removal of its rows, so that the log is
    /// whole. A store with no memory written answers none, and creates nothing.
    ///
    /// # Errors
    /// `Busy`; `Io`.
    fn erasures_after(&self, instance: &str, limit: u32) -> Result<Vec<ErasureNotice>>;

    /// Record that `instance` has swept the log through `seq`, once its sweep has committed. Its
    /// progress never moves back, so a late record from another process changes nothing.
    ///
    /// # Errors
    /// `Busy`; `Io`.
    fn erasure_swept(&self, instance: &str, seq: i64) -> Result<()>;
}

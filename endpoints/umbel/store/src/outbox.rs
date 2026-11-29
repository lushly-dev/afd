//! The erasure log's types (phase 5 specification, section 8.5; D120).
//!
//! Store traits version 4 (phase 6 step 2) folds the two erasure-outbox methods
//! (`erasures_after` and `erasure_swept`) directly into [`crate::MemoryStore`]; this module keeps
//! the shared notice shape and cap.

use crate::memory::Millis;

/// The most ids one entry holds: an erasure of more records appends several entries.
pub const MAX_NOTICE_IDS: usize = 1_000;

/// One entry of a space's erasure log: the memory records one erasure took away.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErasureNotice {
    /// The entry's position in the log, which only grows; [`crate::MemoryStore::erasure_swept`]
    /// records an instance's progress by it.
    pub seq: i64,
    /// The erased memory record ids, sorted, at most [`MAX_NOTICE_IDS`].
    pub ids: Vec<String>,
    /// When the erasure removed the rows.
    pub at: Millis,
}

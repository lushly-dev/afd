//! Shared content-free usage event store trait (phase 5 section 12.1 and 2026-11-10 follow-up;
//! phase 6 sections 3.1 and 5.3).

use serde_json::Value;

use super::StateResult;

/// Most rows one append or purge removes.
pub const PURGE_BATCH: i64 = 4096;
/// One day in milliseconds.
pub const DAY_MS: i64 = 86_400_000;

/// Whose records a usage read may return.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readable {
    /// Every record (operator, `usage.readers`).
    All,
    /// Only records whose principal is in this list (caller and its legacy equivalents).
    Own(Vec<String>),
}

/// One page's query against [`UsageStore::list`].
#[derive(Debug, Clone)]
pub struct UsageQuery {
    /// Visibility scope.
    pub readable: Readable,
    /// Optional principal filter within `readable`.
    pub principal: Option<String>,
    /// Only records at or after this timestamp (epoch ms).
    pub since_ms: Option<i64>,
    /// Only records before this timestamp (epoch ms).
    pub until_ms: Option<i64>,
    /// Only records with row position strictly before this cursor.
    pub before: Option<i64>,
    /// Maximum rows to return.
    pub limit: usize,
    /// Retention cutoff (epoch ms): nothing older is returned.
    pub keep_from_ms: i64,
}

/// One page of usage records, newest first, each with its monotonic row position.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsagePage {
    /// `(position, usage-event.v1 JSON)` pairs.
    pub rows: Vec<(i64, Value)>,
    /// Whether more matching rows follow.
    pub more: bool,
}

/// The command and space a task's creation recorded.
pub type UsageCreation = (Option<String>, Option<String>);

/// Shared usage event store (phase 5 section 12.1, phase 6 section 3.1).
pub trait UsageStore: Send + Sync {
    /// Append `records` (each a `usage-event.v1` JSON object) and add `dropped` to the drop count
    /// of the minute of `now_ms`, in one transaction; purge at most [`PURGE_BATCH`] rows older
    /// than `keep_from_ms`. A record whose `id` is already stored, or repeats one earlier in
    /// `records`, is skipped and the rest are appended.
    ///
    /// # Errors
    /// [`super::StateError`]; nothing is appended on failure.
    fn append(
        &self,
        records: &[Value],
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
    ) -> StateResult<()>;

    /// The `(command, space)` of the `tools/call` by `(principal, actor)` that created `task`, if
    /// recorded.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn creation(
        &self,
        task: &str,
        principal: &str,
        actor: &str,
    ) -> StateResult<Option<UsageCreation>>;

    /// One page of matching usage records, newest first. An absent store is empty.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn list(&self, query: &UsageQuery) -> StateResult<UsagePage>;

    /// Total records dropped since `keep_from_ms`.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn dropped(&self, keep_from_ms: i64) -> StateResult<u64>;

    /// Purge at most [`PURGE_BATCH`] rows older than `keep_from_ms`; returns how many were
    /// removed. An absent store purges nothing and is not created.
    ///
    /// # Errors
    /// [`super::StateError`].
    fn purge(&self, keep_from_ms: i64) -> StateResult<u64>;
}

//! The [`MemoryStore`] trait (phase 3 section 5.2, phase 5 sections 8.4 and 8.5, phase 6
//! section 3.1; D70, D118, D120, D133).

use std::path::Path;

use crate::access::ReaderFilter;
use crate::document::Rev;
use crate::error::{Result, StoreError};
use crate::outbox::ErasureNotice;

use super::{
    AsOf, BackupReceipt, Confirm, Erase, EraseDryRun, EraseOutcome, EraseRequest, EraseTarget,
    Forget, ForgetReceipt, Invalidate, KeyStatus, LeftOut, MemoryBatch, MemoryChange, MemoryClass,
    MemoryCounts, MemoryList, MemoryPage, MemoryReceipt, MemoryRecord, MemoryUsage,
    MemoryVersionMeta, Millis, PushFilter, ReadFlags, RecallPage, RecallQuery, ReindexReceipt,
    ScopeQuery, Sweep, SweepReceipt,
};

/// The memory store of one space (phase 3 section 5.2, phase 6 section 3.1): synchronous,
/// `Send + Sync`, object-safe. While it is not provisioned (nothing written yet), every method
/// but `write`, `checkpoint` and `erasures_after` answers `NotProvisioned` and creates nothing.
pub trait MemoryStore: Send + Sync {
    /// Write a batch. First, outside the write's transaction, roll forward unsettled markers and
    /// purge at most [`super::PURGE_BEFORE_WRITE`] records past their purge date, each in
    /// transactions of its own that stay committed whatever the write answers. Then one
    /// transaction, all or nothing: a used `(owner, authority, idempotency)` replays the first
    /// receipt; a capture key under an erased prefix is refused (`refused: Erased`); the quota is
    /// checked; and each entry is observed on a live record with the same owner, project, class,
    /// content hash, authority and access set, or created, superseding its targets. One revision
    /// per created, observed or superseded record.
    ///
    /// # Errors
    /// `Invalid` (the checks of [`super::MemoryWrite::check`], a used id, a missing supersede
    /// target), `TooLarge`, `QuotaExceeded`, `KeysMissing`, `KeysMismatch`, `Frozen`, `Retired`,
    /// `Busy`, `Io`.
    fn write(&self, batch: MemoryBatch) -> Result<MemoryReceipt>;

    /// Close the current version and insert the next with `valid_until = T` and the invalidation
    /// (phase 3 section 4.1). `recorded_at` is `max(at, current recorded_at)`.
    ///
    /// # Errors
    /// `NotFound` for an absent, unreadable or forgotten id; `KeyAbsent`; `Conflict` on an
    /// `expect_version` mismatch; `Invalid` for a `T` not after `valid_from` or after `at`, or a
    /// derivation reader; `Frozen`; `Retired`.
    fn invalidate(&self, req: Invalidate, reader: &ReaderFilter) -> Result<MemoryVersionMeta>;

    /// A person vouching for their own record (phase 3 section 8.7): the next version has the same
    /// valid interval, authority `person` and the envelope's `confirmation`.
    ///
    /// # Errors
    /// `NotFound` as for [`MemoryStore::invalidate`]; `KeyAbsent`; `Conflict` when the hash
    /// prefix does not match (`MEMORY_CONFIRM_MISMATCH`); `Invalid` when the record is another
    /// principal's, flagged, `transcript` or already `person` (`MEMORY_CONFIRM_NOT_ALLOWED`), or
    /// the reader is a derivation; `Frozen`; `Retired`.
    fn confirm(&self, req: Confirm, reader: &ReaderFilter) -> Result<MemoryVersionMeta>;

    /// The record at the version matching `as_of`, or `None` for absent, purged, forgotten,
    /// unreadable, not matching, expired or flagged (unless `flags` lets those through) alike.
    ///
    /// # Errors
    /// `KeyAbsent`, `SealInvalid` for a readable record that does not open; `NotProvisioned`;
    /// `Retired`; `Invalid` for a derivation reader.
    fn get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>>;

    /// Every version, oldest first; empty when absent or unreadable.
    ///
    /// # Errors
    /// As [`MemoryStore::get`].
    fn history(&self, id: &str, reader: &ReaderFilter) -> Result<Vec<MemoryRecord>>;

    /// Readable records matching the query, newest recorded first, then id.
    ///
    /// # Errors
    /// `Invalid` for a bad limit or a derivation reader; `NotProvisioned`; `Retired`.
    fn list(&self, query: &MemoryList, reader: &ReaderFilter) -> Result<MemoryPage>;

    /// Matches and filters in one statement; hits in rank order, with no score.
    ///
    /// # Errors
    /// `Invalid` for a bad limit or a derivation reader; `QueryTooBroad`; `NotProvisioned`;
    /// `Retired`.
    fn recall(&self, query: &RecallQuery, reader: &ReaderFilter) -> Result<RecallPage>;

    /// Per class asked for (every class when empty), the readable current records that the push
    /// rule or the flag rule keeps out of a bundle. Reads no key. Expiry is measured at `now`.
    ///
    /// # Errors
    /// `Invalid` for a derivation reader; `NotProvisioned`; `Retired`.
    fn left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut>;

    /// Erase the owner's records (phase 3 section 5.4's order): their keys destroyed, rows
    /// removed, a tombstone and an `Erased` change each, an erasure outbox entry appended in the
    /// removal transaction, and their capture prefixes erased. Idempotent.
    ///
    /// # Errors
    /// `Invalid` for a malformed selector; `Busy` before the erasure point; `Frozen`; `Retired`;
    /// `NotProvisioned`.
    fn forget(&self, req: Forget) -> Result<ForgetReceipt>;

    /// Purge at most `limit` records past their purge date, and idempotency receipts older than
    /// [`super::IDEMPOTENCY_KEEP_MS`].
    ///
    /// # Errors
    /// `Invalid` for a bad limit; `Busy`; `Frozen`; `Retired`; `NotProvisioned`.
    fn sweep(&self, req: Sweep) -> Result<SweepReceipt>;

    /// Rebuild the lexical lane (phase 3 section 5.4); removes orphan keys only when asked.
    ///
    /// # Errors
    /// `Busy`, `Io`, `Frozen`, `Retired`, `NotProvisioned`.
    fn reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt>;

    /// Write the stripped copy of phase 3 section 5.4 into `dest`, never the key file.
    ///
    /// Retained for the embedded backend's physical backups until phase 6 step 6; new backups and
    /// the conformance suite use [`crate::StoreAdmin::export`] and [`crate::StoreAdmin::import`].
    ///
    /// # Errors
    /// `Io`, `NotProvisioned`, `Retired`.
    fn backup(&self, dest: &Path) -> Result<BackupReceipt>;

    /// The key file's or keyring epochs' state.
    ///
    /// # Errors
    /// `Io`, `NotProvisioned`, `Retired`.
    fn key_status(&self) -> Result<KeyStatus>;

    /// Changes after `after`, ascending, at most `limit` (1 to
    /// [`super::MAX_MEMORY_CHANGES_LIMIT`]), filtered by the access the record had at the change
    /// and, when given, by trace id.
    ///
    /// # Errors
    /// `Invalid` for a bad limit or a derivation reader; `NotProvisioned`; `Retired`.
    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>>;

    /// The last memory revision. A true count, so the host hides it from plugins.
    ///
    /// # Errors
    /// `NotProvisioned`, `Retired`, `Io`.
    fn head(&self) -> Result<Rev>;

    /// The owner's stored records and bytes, and the writes and bytes of `(owner, agent)` at or
    /// after `since`.
    ///
    /// # Errors
    /// `NotProvisioned`, `Retired`, `Io`.
    fn usage(&self, owner: &str, agent: Option<&str>, since: Millis) -> Result<MemoryUsage>;

    /// Counts by class and state at `now`, with `expiring_soon` within `expiring_within_ms`,
    /// over what `reader` can read.
    ///
    /// # Errors
    /// `Invalid` for a derivation reader; `NotProvisioned`; `Retired`.
    fn counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts>;

    /// Best-effort maintenance, as phase 2's. The default does nothing.
    ///
    /// # Errors
    /// `Io` when the maintenance itself fails for a reason other than being busy.
    fn checkpoint(&self) -> Result<()> {
        Ok(())
    }

    /// The records `memory-erase` would reach (phase 5 section 8.4): every live record one of
    /// `owners` owns (or, with `ids`, those of them among `ids`), **whatever its access set**,
    /// with its current version, sorted by id. No reader filter applies; only the host's memory
    /// services call it, for a verified eraser. Reads no key and no text.
    ///
    /// # Errors
    /// `Invalid` for malformed owners or ids; `NotProvisioned`; `Retired`; `Io`.
    fn erase_targets(&self, owners: &[String], ids: Option<&[String]>) -> Result<Vec<EraseTarget>> {
        let _ = (owners, ids);
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Erase what [`MemoryStore::erase_targets`] selects, on phase 3's forget path (keys first,
    /// D73, D82), only when its plan is `req.plan`, taking `req.request` (when named) in the same
    /// first transaction and appending to the erasure outbox in the removal transaction.
    /// Idempotent past the erasure point, as forget is.
    ///
    /// # Errors
    /// `Invalid` for a malformed request; `Busy` before the erasure point; `Frozen`; `Retired`;
    /// `NotProvisioned`.
    fn erase(&self, req: Erase) -> Result<EraseOutcome> {
        let _ = req;
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Record an erase request of the two-person rule (phase 5 section 8.4), first purging the
    /// expired ones (`secure_delete`). Holds no text and no record id.
    ///
    /// # Errors
    /// `Invalid` for a malformed request or a used id; `NotProvisioned`; `Frozen`; `Retired`;
    /// `Busy`; `Io`.
    fn erase_request_create(&self, req: EraseRequest, now: Millis) -> Result<()> {
        let _ = (req, now);
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// The pending erase request `id`, after purging the expired ones: `None` for one that ran,
    /// expired, was voided or never existed.
    ///
    /// # Errors
    /// `NotProvisioned`; `Retired`; `Busy`; `Io`.
    fn erase_request(&self, id: &str, now: Millis) -> Result<Option<EraseRequest>> {
        let _ = (id, now);
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Record an eraser's dry run (phase 5 section 8.4), replacing an earlier one of the same
    /// eraser, target and plan, first purging the expired ones.
    ///
    /// # Errors
    /// `Invalid` for a malformed dry run; `NotProvisioned`; `Frozen`; `Retired`; `Busy`; `Io`.
    fn erase_dry_run_record(&self, run: EraseDryRun) -> Result<()> {
        let _ = run;
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Whether `eraser` ran a dry run of `target` giving `plan` that has not expired at `now`;
    /// with `take`, it is used up (`secure_delete`).
    ///
    /// # Errors
    /// `NotProvisioned`; `Frozen` (when `take`); `Retired`; `Busy`; `Io`.
    fn erase_dry_run(
        &self,
        eraser: &str,
        target: &str,
        plan: &str,
        now: Millis,
        take: bool,
    ) -> Result<bool> {
        let _ = (eraser, target, plan, now, take);
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Void the erase request `id` (`secure_delete`); whether one was there.
    ///
    /// # Errors
    /// `NotProvisioned`; `Frozen`; `Retired`; `Busy`; `Io`.
    fn erase_request_void(&self, id: &str) -> Result<bool> {
        let _ = id;
        Err(StoreError::invalid("this memory backend does not erase"))
    }

    /// Up to `limit` erasure-outbox entries `instance` has not swept, oldest first (phase 5
    /// section 8.5, folded into `MemoryStore` in traits version 4).
    ///
    /// First finishes any erasure a crash left between key destruction and row removal, so the
    /// log is whole before any read sees it. An unprovisioned store answers empty and creates
    /// nothing.
    ///
    /// # Errors
    /// `Busy`; `Retired`; `Io`.
    fn erasures_after(&self, instance: &str, limit: u32) -> Result<Vec<ErasureNotice>> {
        let _ = (instance, limit);
        Err(StoreError::invalid(
            "this memory backend keeps no erasure outbox",
        ))
    }

    /// Record that `instance` has swept the erasure outbox through `seq`, once its sweep has
    /// committed. Progress never moves back, so a late call from another process changes nothing.
    ///
    /// # Errors
    /// `Busy`; `Frozen`; `Retired`; `Io`.
    fn erasure_swept(&self, instance: &str, seq: i64) -> Result<()> {
        let _ = (instance, seq);
        Err(StoreError::invalid(
            "this memory backend keeps no erasure outbox",
        ))
    }
}

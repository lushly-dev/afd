//! The memory groups' faults: `memory_exactness` and `memory_erase`.

use std::path::Path;
use std::sync::Arc;

use super::{caught, run_space};
use crate::support;
use umbel_store::memory::{
    AsOf, BackupReceipt, Confirm, Erase, EraseDryRun, EraseOutcome, EraseRequest, EraseTarget,
    Forget, ForgetReceipt, Invalidate, KeyStatus, LeftOut, MemoryBatch, MemoryChange, MemoryClass,
    MemoryCounts, MemoryList, MemoryPage, MemoryReceipt, MemoryRecord, MemoryUsage,
    MemoryVersionMeta, Millis, PushFilter, ReadFlags, RecallPage, RecallQuery, ReindexReceipt,
    ScopeQuery, Sweep, SweepReceipt,
};
use umbel_store::outbox::ErasureNotice;
use umbel_store::{MemoryStore, ReaderFilter, Rev, StoreError};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum MemoryFault {
    /// Recall ranks over every reader's records, then drops what this one cannot read.
    RecallRanksEverything,
    /// The outbox answers every entry to every instance, whatever its progress.
    OutboxIgnoresProgress,
}

struct FaultyMemory {
    inner: Arc<dyn MemoryStore>,
    fault: MemoryFault,
}

/// A reader holding every token the suite's memory cases give records.
fn everyone() -> ReaderFilter {
    ReaderFilter::tokens([
        "space",
        "group:eng",
        "principal:human:ada",
        "principal:human:bo",
        "principal:human:corp/bo",
        "principal:human:corp/cy",
    ])
    .unwrap_or_else(|_| ReaderFilter::derivation())
}

impl MemoryStore for FaultyMemory {
    fn write(&self, batch: MemoryBatch) -> Result<MemoryReceipt, StoreError> {
        self.inner.write(batch)
    }
    fn invalidate(
        &self,
        req: Invalidate,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.inner.invalidate(req, reader)
    }
    fn confirm(
        &self,
        req: Confirm,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.inner.confirm(req, reader)
    }
    fn get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>, StoreError> {
        self.inner.get(id, as_of, flags, reader)
    }
    fn history(&self, id: &str, reader: &ReaderFilter) -> Result<Vec<MemoryRecord>, StoreError> {
        self.inner.history(id, reader)
    }
    fn list(&self, query: &MemoryList, reader: &ReaderFilter) -> Result<MemoryPage, StoreError> {
        self.inner.list(query, reader)
    }
    fn recall(&self, query: &RecallQuery, reader: &ReaderFilter) -> Result<RecallPage, StoreError> {
        if self.fault != MemoryFault::RecallRanksEverything {
            return self.inner.recall(query, reader);
        }
        let mut page = self.inner.recall(query, &everyone())?;
        page.hits.retain(|hit| reader.admits(&hit.record.access));
        for (n, hit) in page.hits.iter_mut().enumerate() {
            hit.rank = u32::try_from(n + 1).unwrap_or(u32::MAX);
        }
        Ok(page)
    }
    fn left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut, StoreError> {
        self.inner
            .left_out(scope, classes, push, as_of, now, reader)
    }
    fn forget(&self, req: Forget) -> Result<ForgetReceipt, StoreError> {
        self.inner.forget(req)
    }
    fn sweep(&self, req: Sweep) -> Result<SweepReceipt, StoreError> {
        self.inner.sweep(req)
    }
    fn reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt, StoreError> {
        self.inner.reindex(remove_orphans)
    }
    fn backup(&self, dest: &Path) -> Result<BackupReceipt, StoreError> {
        self.inner.backup(dest)
    }
    fn key_status(&self) -> Result<KeyStatus, StoreError> {
        self.inner.key_status()
    }
    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, StoreError> {
        self.inner.changes(after, limit, reader, trace)
    }
    fn head(&self) -> Result<Rev, StoreError> {
        self.inner.head()
    }
    fn usage(
        &self,
        owner: &str,
        agent: Option<&str>,
        since: Millis,
    ) -> Result<MemoryUsage, StoreError> {
        self.inner.usage(owner, agent, since)
    }
    fn counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts, StoreError> {
        self.inner.counts(now, expiring_within_ms, reader)
    }
    fn checkpoint(&self) -> Result<(), StoreError> {
        self.inner.checkpoint()
    }
    fn erase_targets(
        &self,
        owners: &[String],
        ids: Option<&[String]>,
    ) -> Result<Vec<EraseTarget>, StoreError> {
        self.inner.erase_targets(owners, ids)
    }
    fn erase(&self, req: Erase) -> Result<EraseOutcome, StoreError> {
        self.inner.erase(req)
    }
    fn erase_request_create(&self, req: EraseRequest, now: Millis) -> Result<(), StoreError> {
        self.inner.erase_request_create(req, now)
    }
    fn erase_request(&self, id: &str, now: Millis) -> Result<Option<EraseRequest>, StoreError> {
        self.inner.erase_request(id, now)
    }
    fn erase_dry_run_record(&self, run: EraseDryRun) -> Result<(), StoreError> {
        self.inner.erase_dry_run_record(run)
    }
    fn erase_dry_run(
        &self,
        eraser: &str,
        target: &str,
        plan: &str,
        now: Millis,
        take: bool,
    ) -> Result<bool, StoreError> {
        self.inner.erase_dry_run(eraser, target, plan, now, take)
    }
    fn erase_request_void(&self, id: &str) -> Result<bool, StoreError> {
        self.inner.erase_request_void(id)
    }
    fn erasures_after(&self, instance: &str, limit: u32) -> Result<Vec<ErasureNotice>, StoreError> {
        if self.fault == MemoryFault::OutboxIgnoresProgress {
            return self.inner.erasures_after("an-instance-never-swept", limit);
        }
        self.inner.erasures_after(instance, limit)
    }
    fn erasure_swept(&self, instance: &str, seq: i64) -> Result<(), StoreError> {
        self.inner.erasure_swept(instance, seq)
    }
}

#[test]
fn each_memory_fault_is_caught() {
    for (fault, group, case, because) in [
        (
            MemoryFault::RecallRanksEverything,
            "memory_exactness",
            "unreadable_records_change_no_byte_of_a_recall",
            "recall moved with ada's records",
        ),
        (
            MemoryFault::OutboxIgnoresProgress,
            "memory_erase",
            "the_outbox_lists_each_erasure_and_progress_is_each_instances",
            "an instance's progress",
        ),
    ] {
        let report = run_space(group, support::spawn_writer, |mut stores| {
            let inner = stores.memory.take().expect("a memory store");
            stores.memory = Some(Arc::new(FaultyMemory { inner, fault }));
            stores
        });
        caught(&report, group, case, &format!("{fault:?}"), because);
    }
}
